//! CalDAV and CardDAV for accounts on a custom server
//! (docs/custom-imap-smtp-architecture.md, section 6).
//!
//! libdav builds each request and reads each reply; it does no I/O itself.
//! This module sends them, over the same connection code as IMAP (net.rs):
//! TLS always, the operating system's certificate store, and no addresses on
//! this machine or the local network unless the user allowed them.
//!
//! A handle only reaches the hosts found while it was opened, including where
//! a redirect went during discovery. Every href the webview passes in has to
//! be inside the calendar or address book home that discovery found, so a
//! handle cannot be used to read other paths on the server either.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use http::{header, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use libdav::caldav::{CreateCalendar, FindCalendars, GetCalendarResources};
use libdav::carddav::{CreateAddressBook, FindAddressBooks, GetAddressBookResources};
use libdav::dav::{
    make_relative_url, Delete, FindPropertyHrefs, GetProperties, ListResources, PutResource,
    SetProperty, SyncCollection, SyncCollectionParseError,
};
use libdav::encoding::normalise_percent_encoded;
use libdav::names;
use libdav::requests::{DavRequest, ParseResponseError};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use super::error::MailError;
use super::net;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// A reply larger than this is refused. A multiget batch of 50 large events
/// stays well under it.
const MAX_REPLY_BYTES: usize = 32 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
/// Resources fetched per multiget request.
pub const MULTIGET_BATCH: usize = 50;

/// Opens a secured connection to a host. Tests swap in one that trusts the
/// test server's certificate.
pub type Connect = Arc<
    dyn Fn(
            String,
            u16,
            bool,
        ) -> Pin<Box<dyn Future<Output = Result<TlsStream<TcpStream>, MailError>> + Send>>
        + Send
        + Sync,
>;

/// The system's check, and for the server the settings start at (that host
/// and port, and no other), the certificate the user chose to trust there:
/// a self-signed one on a home server, as for mail (net::upgrade).
pub fn connect_for(settings: &DavSettings) -> Connect {
    let trusted = settings
        .trusted_cert
        .as_ref()
        .filter(|print| !print.trim().is_empty())
        .and_then(|print| {
            let origin = Origin::of(&settings.start().ok()?).ok()?;
            Some((origin.host, origin.port, print.clone()))
        });
    Arc::new(move |host, port, allow_local| {
        let pinned = trusted
            .as_ref()
            .filter(|(at, on, _)| at.eq_ignore_ascii_case(&host) && *on == port)
            .map(|(_, _, print)| print.clone());
        Box::pin(async move { net::connect_tls(&host, port, allow_local, pinned.as_deref()).await })
    })
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DavAuth {
    #[default]
    Password,
    /// An OAuth access token, in the password field.
    Bearer,
}

// No Debug: the password must never reach a log line.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DavSettings {
    /// Where to start: `https://host[:port][/path]`. A bare host is fine;
    /// discovery finds the rest.
    pub url: String,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub auth: DavAuth,
    /// The SHA-256 fingerprint of a certificate the user chose to trust for
    /// the server `url` names, when the system does not trust it.
    #[serde(default)]
    pub trusted_cert: Option<String>,
    /// Set only by the engine's own tests. The page cannot set it: a server
    /// on the local network is allowed through local_hosts.rs instead.
    #[serde(skip_deserializing)]
    pub allow_local: bool,
}

/// Where a server answers: scheme is always https.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
struct Origin {
    host: String,
    port: u16,
}

impl Origin {
    fn of(uri: &Uri) -> Result<Self, MailError> {
        if uri.scheme_str() != Some("https") {
            return Err(MailError::input(
                "The server address has to start with https://",
            ));
        }
        let authority = uri
            .authority()
            .ok_or_else(|| MailError::input("That is not a valid server address"))?;
        if authority.as_str().contains('@') {
            return Err(MailError::input(
                "Put the username in its own field, not in the address",
            ));
        }
        let host = authority
            .host()
            .trim_start_matches('[')
            .trim_end_matches(']');
        if !net::valid_host(host) {
            return Err(MailError::input("That is not a valid server name"));
        }
        Ok(Self {
            host: host.to_ascii_lowercase(),
            port: authority.port_u16().unwrap_or(443),
        })
    }

    /// The host and port as written in an address or a Host header. An IPv6
    /// address goes in brackets there (RFC 3986 3.2.2): left bare, its colons
    /// read as a port, and building the address failed.
    fn authority(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.port == 443 {
            host
        } else {
            format!("{host}:{}", self.port)
        }
    }

    fn base(&self) -> Uri {
        let authority = self.authority();
        Uri::builder()
            .scheme("https")
            .authority(authority)
            .path_and_query("/")
            .build()
            .expect("a checked host makes a valid URI")
    }
}

impl DavSettings {
    fn start(&self) -> Result<Uri, MailError> {
        let raw = self.url.trim();
        let with_scheme = if raw.contains("://") {
            raw.to_string()
        } else {
            format!("https://{raw}")
        };
        let uri: Uri = with_scheme
            .parse()
            .map_err(|_| MailError::input("That is not a valid server address"))?;
        Origin::of(&uri)?;
        Ok(uri)
    }

    pub fn validate(&self) -> Result<(), MailError> {
        self.start()?;
        if self.username.is_empty() || self.password.is_empty() {
            return Err(MailError::input("A username and password are required"));
        }
        if self.username.contains(['\r', '\n']) || self.password.contains(['\r', '\n']) {
            return Err(MailError::input("The username or password is not valid"));
        }
        Ok(())
    }

    fn authorization(&self) -> String {
        match self.auth {
            DavAuth::Password => {
                let raw = format!("{}:{}", self.username, self.password);
                format!(
                    "Basic {}",
                    base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
                )
            }
            DavAuth::Bearer => format!("Bearer {}", self.password),
        }
    }
}

/// Calendars or address books.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Calendar,
    Contacts,
}

impl Kind {
    fn content_type(self) -> &'static str {
        match self {
            Kind::Calendar => "text/calendar; charset=utf-8",
            Kind::Contacts => "text/vcard; charset=utf-8",
        }
    }
}

/// A home set: the server it is on and the path everything else sits under.
#[derive(Clone, Debug)]
struct Home {
    origin: Origin,
    path: String,
}

/// What discovery found for one account.
#[derive(Clone)]
pub struct DavAccount {
    authorization: String,
    /// Hosts that asked for a password (answered 401 without one).
    challenged: Challenged,
    allow_local: bool,
    connect: Connect,
    /// Connections kept open between requests.
    pool: Pool,
    calendars: Option<Home>,
    contacts: Option<Home>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub calendars: bool,
    pub contacts: bool,
    /// The paths new calendars and address books are created under.
    pub calendar_home: Option<String>,
    pub contacts_home: Option<String>,
}

impl DavAccount {
    pub fn found(&self) -> Found {
        Found {
            calendars: self.calendars.is_some(),
            contacts: self.contacts.is_some(),
            calendar_home: self.calendars.as_ref().map(|h| h.path.clone()),
            contacts_home: self.contacts.as_ref().map(|h| h.path.clone()),
        }
    }

    fn home(&self, kind: Kind) -> Result<&Home, MailError> {
        match kind {
            Kind::Calendar => self.calendars.as_ref(),
            Kind::Contacts => self.contacts.as_ref(),
        }
        .ok_or_else(|| {
            MailError::new(
                "unsupported",
                match kind {
                    Kind::Calendar => "This server has no calendars for this account",
                    Kind::Contacts => "This server has no address book for this account",
                },
            )
        })
    }

    /// Close the connections kept between requests. They are probably dead
    /// after the computer slept or the network changed.
    pub fn close_kept_connections(&self) {
        self.pool.clear();
    }

    /// An href from the webview, checked to be inside the home set.
    fn inside<'a>(&self, kind: Kind, href: &'a str) -> Result<(&Home, &'a str), MailError> {
        let home = self.home(kind)?;
        let ok = href.starts_with('/')
            && href.starts_with(home.path.as_str())
            && !href.split('/').any(leaves_the_folder)
            && !href.contains(['\r', '\n', '?', '#', '\\']);
        if !ok {
            return Err(MailError::input("That item is not in this account"));
        }
        Ok((home, href))
    }

    async fn run<R>(&self, origin: &Origin, request: R) -> Result<R::Response, MailError>
    where
        R: DavRequest,
        R::ParseError: std::fmt::Display,
    {
        let prepared = request
            .prepare_request(origin.base())
            .map_err(|e| MailError::new("input", e.to_string()))?;
        let (parts, body) = send_signed_in(
            &self.connect,
            &self.pool,
            &self.authorization,
            &self.challenged,
            self.allow_local,
            origin,
            prepared,
        )
        .await?;
        status_error(parts.status)?;
        request
            .parse_response(&parts, &body)
            .map_err(|e| MailError::new("server", e.to_string()))
    }

    pub async fn collections(&self, kind: Kind) -> Result<Vec<Collection>, MailError> {
        let home = self.home(kind)?.clone();
        let found = match kind {
            Kind::Calendar => {
                self.run(&home.origin, FindCalendars::new(&home.path))
                    .await?
                    .calendars
            }
            Kind::Contacts => {
                self.run(&home.origin, FindAddressBooks::new(&home.path))
                    .await?
                    .addressbooks
            }
        };
        let wanted: Vec<&libdav::PropertyName> = match kind {
            Kind::Calendar => vec![
                &names::DISPLAY_NAME,
                &names::CALENDAR_COLOUR,
                &names::CALENDAR_DESCRIPTION,
                &names::CALENDAR_ORDER,
                &names::SYNC_TOKEN,
            ],
            Kind::Contacts => vec![
                &names::DISPLAY_NAME,
                &names::ADDRESSBOOK_DESCRIPTION,
                &names::SYNC_TOKEN,
            ],
        };
        let mut out = Vec::with_capacity(found.len());
        for collection in found {
            // A collection somewhere else on the server is not this account's.
            if !collection.href.starts_with(&home.path) {
                continue;
            }
            let values = self
                .run(&home.origin, GetProperties::new(&collection.href, &wanted))
                .await
                .map(|r| {
                    r.values
                        .into_iter()
                        .map(|(name, value)| (name.name(), value))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let get = |name: &str| {
                values
                    .iter()
                    .find(|(n, _)| *n == name)
                    .and_then(|(_, v)| v.clone())
                    .filter(|v| !v.is_empty())
            };
            // Asked apart from the rest: its value is elements, not text.
            let read_only = self
                .run(
                    &home.origin,
                    Privileges {
                        href: &collection.href,
                    },
                )
                .await
                .is_ok_and(|granted| is_read_only(&granted));
            let components = match kind {
                Kind::Calendar => self
                    .run(
                        &home.origin,
                        Components {
                            href: &collection.href,
                        },
                    )
                    .await
                    .unwrap_or_default(),
                Kind::Contacts => Vec::new(),
            };
            out.push(Collection {
                read_only,
                components,
                name: get("displayname"),
                color: get("calendar-color"),
                description: get("calendar-description").or_else(|| get("addressbook-description")),
                order: get("calendar-order").and_then(|v| v.trim().parse().ok()),
                sync_token: get("sync-token"),
                supports_sync: collection.supports_sync,
                etag: collection.etag,
                href: collection.href,
            });
        }
        Ok(out)
    }

    /// What changed in a collection since `token`. Without a token, or when
    /// the server no longer accepts it, every resource is listed and `full`
    /// is set: anything the caller holds that is not listed is gone.
    pub async fn changes(
        &self,
        kind: Kind,
        href: &str,
        token: Option<&str>,
    ) -> Result<Changes, MailError> {
        let (home, href) = self.inside(kind, href)?;
        let home = home.clone();
        let first = token.filter(|t| !t.is_empty());
        let mut since = first.map(str::to_string);
        let mut changed: Vec<Listed> = Vec::new();
        let mut deleted: Vec<String> = Vec::new();
        // A server may answer in parts: it marks the collection 507 and gives
        // a token to ask for the rest with (RFC 6578 section 3.6). Taking the
        // first part as everything would make the app drop what it did not
        // see, on a first sync, and never be sent it again.
        for _ in 0..MAX_SYNC_PARTS {
            let Some(part) = self.changes_part(&home, href, since.as_deref()).await? else {
                return self.list_all(&home, href).await;
            };
            for gone in part.deleted {
                changed.retain(|c| c.href != gone);
                if !deleted.contains(&gone) {
                    deleted.push(gone);
                }
            }
            for item in part.changed {
                deleted.retain(|d| *d != item.href);
                changed.retain(|c| c.href != item.href);
                changed.push(item);
            }
            since = Some(part.token);
            if !part.truncated {
                return Ok(Changes {
                    full: first.is_none(),
                    token: since,
                    changed,
                    deleted,
                });
            }
        }
        // Still more after many parts: what came is kept, and the rest comes
        // with the token next time. Not everything was listed, so nothing
        // the app holds may be taken as gone.
        Ok(Changes {
            full: false,
            token: since,
            changed,
            deleted,
        })
    }

    /// One sync-collection request. None when the token was refused or the
    /// server cannot sync, so everything has to be listed instead.
    async fn changes_part(
        &self,
        home: &Home,
        href: &str,
        since: Option<&str>,
    ) -> Result<Option<SyncPart>, MailError> {
        let mut request = SyncCollection::new(href);
        if let Some(token) = since {
            request = request.with_sync_token(token);
        }
        let prepared = request
            .prepare_request(home.origin.base())
            .map_err(|e| MailError::new("input", e.to_string()))?;
        let (parts, body) = send_signed_in(
            &self.connect,
            &self.pool,
            &self.authorization,
            &self.challenged,
            self.allow_local,
            &home.origin,
            prepared,
        )
        .await?;
        // A token the server no longer knows comes back as 403 with a
        // precondition (RFC 6578 section 3.2), and from some servers as 409
        // or 412. None of them is a sign-in problem or a lost change.
        if since.is_some()
            && matches!(
                parts.status,
                StatusCode::CONFLICT | StatusCode::PRECONDITION_FAILED
            )
        {
            return Ok(None);
        }
        let parsed = request.parse_response(&parts, &body);
        if !matches!(parsed, Err(SyncCollectionParseError::PreconditionFailed(_))) {
            status_error(parts.status)?;
        }
        let Ok(sync) = parsed else {
            return Ok(None);
        };
        Ok(Some(SyncPart {
            token: sync.new_sync_token,
            truncated: answered_in_part(&body),
            changed: sync
                .changed
                .into_iter()
                .filter(|r| r.href.starts_with(&home.path))
                .map(|r| Listed {
                    href: r.href,
                    etag: r.etag,
                })
                .collect(),
            deleted: sync
                .deleted
                .into_iter()
                .filter(|h| h.starts_with(&home.path))
                .collect(),
        }))
    }

    /// Every resource in a collection, for a server that cannot say what
    /// changed.
    async fn list_all(&self, home: &Home, href: &str) -> Result<Changes, MailError> {
        let listed = self.run(&home.origin, ListResources::new(href)).await?;
        Ok(Changes {
            full: true,
            token: None,
            changed: listed
                .resources
                .into_iter()
                .filter(|r| r.href.starts_with(&home.path) && r.href != href)
                .map(|r| Listed {
                    href: r.href,
                    etag: r.etag,
                })
                .collect(),
            deleted: Vec::new(),
        })
    }

    /// The data of up to MULTIGET_BATCH resources in one collection.
    pub async fn get(
        &self,
        kind: Kind,
        collection: &str,
        hrefs: &[String],
    ) -> Result<Vec<Fetched>, MailError> {
        let (home, collection) = self.inside(kind, collection)?;
        let home = home.clone();
        if hrefs.len() > MULTIGET_BATCH {
            return Err(MailError::input("Too many items in one request"));
        }
        for href in hrefs {
            self.inside(kind, href)?;
        }
        let resources = match kind {
            Kind::Calendar => {
                self.run(
                    &home.origin,
                    GetCalendarResources::new(collection).with_hrefs(hrefs),
                )
                .await?
                .resources
            }
            Kind::Contacts => {
                self.run(
                    &home.origin,
                    GetAddressBookResources::new(collection).with_hrefs(hrefs),
                )
                .await?
                .resources
            }
        };
        Ok(resources
            .into_iter()
            .filter(|r| r.href.starts_with(&home.path))
            .map(|r| match r.content {
                Ok(content) => Fetched {
                    href: r.href,
                    etag: Some(content.etag),
                    data: Some(content.data),
                    status: None,
                },
                Err(status) => Fetched {
                    href: r.href,
                    etag: None,
                    data: None,
                    status: Some(status.as_u16()),
                },
            })
            .collect())
    }

    /// Create (no etag) or replace (the etag it was based on) one resource.
    /// Returns the new etag when the server says it.
    pub async fn put(
        &self,
        kind: Kind,
        href: &str,
        data: String,
        etag: Option<String>,
    ) -> Result<Option<String>, MailError> {
        let (home, href) = self.inside(kind, href)?;
        let home = home.clone();
        let content_type = kind.content_type();
        let response = match etag {
            Some(etag) => {
                self.run(
                    &home.origin,
                    PutResource::new(href).update(data, content_type, etag),
                )
                .await?
            }
            None => {
                self.run(
                    &home.origin,
                    PutResource::new(href).create(data, content_type),
                )
                .await?
            }
        };
        Ok(response.etag)
    }

    pub async fn delete(&self, kind: Kind, href: &str, etag: String) -> Result<(), MailError> {
        let (home, href) = self.inside(kind, href)?;
        let home = home.clone();
        match self
            .run(&home.origin, Delete::new(href).with_etag(etag))
            .await
        {
            Ok(_) => Ok(()),
            // Already gone is what was asked for.
            Err(err) if err.kind == "missing" => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Delete a whole calendar or address book. Never the home itself.
    pub async fn delete_collection(&self, kind: Kind, href: &str) -> Result<(), MailError> {
        let (home, href) = self.inside(kind, href)?;
        let home = home.clone();
        if href.trim_end_matches('/') == home.path.trim_end_matches('/') {
            return Err(MailError::input("That is not a calendar or address book"));
        }
        match self.run(&home.origin, Delete::new(href).force()).await {
            Ok(_) => Ok(()),
            Err(err) if err.kind == "missing" => Ok(()),
            Err(err) => Err(err),
        }
    }

    pub async fn create_calendar(
        &self,
        href: &str,
        name: &str,
        color: Option<&str>,
    ) -> Result<(), MailError> {
        let (home, href) = self.inside(Kind::Calendar, href)?;
        let home = home.clone();
        let color = color.filter(|c| !c.is_empty());
        // MKCALENDAR (RFC 4791) is what calendar servers have supported the
        // longest, and the only way caldav-adapter (Forward Email's server)
        // creates one. Extended MKCOL (RFC 5689), libdav's choice, is tried
        // only when a server does not know MKCALENDAR.
        match self
            .run(&home.origin, MkCalendar { href, name, color })
            .await
        {
            Err(err) if err.kind == "unsupported" => {
                let mut request = CreateCalendar::new(href).with_display_name(name);
                if let Some(color) = color {
                    request = request.with_colour(color);
                }
                self.run(&home.origin, request).await?;
                Ok(())
            }
            other => other.map(|_| ()),
        }
    }

    /// Create an address book with Extended MKCOL (RFC 6352 section 6.3.1).
    /// For an account whose home has none yet, as on a fresh Radicale.
    pub async fn create_address_book(&self, href: &str, name: &str) -> Result<(), MailError> {
        let (home, href) = self.inside(Kind::Contacts, href)?;
        let home = home.clone();
        self.run(
            &home.origin,
            CreateAddressBook::new(href).with_display_name(name),
        )
        .await?;
        Ok(())
    }

    /// Rename or recolour a collection. `property` is "name" or "color".
    pub async fn set_property(
        &self,
        kind: Kind,
        href: &str,
        property: &str,
        value: Option<&str>,
    ) -> Result<(), MailError> {
        let (home, href) = self.inside(kind, href)?;
        let home = home.clone();
        let name = match property {
            "name" => &names::DISPLAY_NAME,
            "color" if kind == Kind::Calendar => &names::CALENDAR_COLOUR,
            _ => return Err(MailError::input("That setting cannot be changed")),
        };
        self.run(&home.origin, SetProperty::new(href, name, value))
            .await?;
        Ok(())
    }
}

/// What the signed-in user may do with a collection: its
/// current-user-privilege-set (RFC 3744 section 5.4), as the names of the
/// privileges. libdav reads a property's text, and this one has none.
struct Privileges<'a> {
    href: &'a str,
}

/// Whether one piece of a path steps out of its folder: "." or "..", also
/// when written with percent signs ("%2e%2e", "..%2f"), which a server or
/// the proxy in front of it may read the same way. The piece is read as it
/// would be after one round of decoding, and a slash or backslash that
/// decoding brings out splits it again.
fn leaves_the_folder(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    let hex = |byte: Option<&u8>| byte.and_then(|b| (*b as char).to_digit(16));
    let mut plain: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match (bytes[at], hex(bytes.get(at + 1)), hex(bytes.get(at + 2))) {
            (b'%', Some(high), Some(low)) => {
                plain.push((high * 16 + low) as u8);
                at += 3;
            }
            (byte, _, _) => {
                plain.push(byte);
                at += 1;
            }
        }
    }
    plain
        .split(|byte| matches!(byte, b'/' | b'\\'))
        .any(|piece| piece == b"." || piece == b"..")
}

/// The names of the privileges in a PROPFIND answer. Empty when the server
/// did not say (the property comes back empty under a 404 status).
fn granted_privileges(body: &[u8]) -> Vec<String> {
    let mut reader = quick_xml::Reader::from_reader(body);
    let mut inside = false;
    let mut granted = Vec::new();
    loop {
        use quick_xml::events::Event;
        match reader.read_event() {
            Ok(event @ (Event::Start(_) | Event::Empty(_))) => {
                let opens = matches!(event, Event::Start(_));
                let (Event::Start(e) | Event::Empty(e)) = event else {
                    continue;
                };
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if name == "current-user-privilege-set" {
                    // Written as an empty element it holds nothing, and
                    // what follows it is not in it.
                    inside = opens;
                } else if inside && name != "privilege" {
                    granted.push(name);
                }
            }
            Ok(Event::End(e)) if e.local_name().as_ref() == b"current-user-privilege-set" => {
                inside = false;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    granted
}

/// Read-only means the server listed what is allowed and nothing in the list
/// lets an item be added or changed. A server that lists nothing is taken to
/// allow changes, as before: it will refuse one itself if it does not.
fn is_read_only(granted: &[String]) -> bool {
    const CHANGES: [&str; 4] = ["all", "write", "write-content", "bind"];
    !granted.is_empty() && !granted.iter().any(|p| CHANGES.contains(&p.as_str()))
}

impl DavRequest for Privileges<'_> {
    type Response = Vec<String>;
    type ParseError = ParseResponseError;
    type Error<E> = libdav::dav::WebDavError<E>;

    fn prepare_request(&self, base_url: Uri) -> Result<Request<String>, http::Error> {
        Request::builder()
            .method(http::Method::from_bytes(b"PROPFIND")?)
            .uri(make_relative_url(base_url, self.href)?)
            .header("Depth", "0")
            .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(
                concat!(
                    r#"<?xml version="1.0" encoding="utf-8"?>"#,
                    r#"<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-privilege-set/></D:prop></D:propfind>"#
                )
                .to_string(),
            )
    }

    fn parse_response(
        &self,
        parts: &http::response::Parts,
        body: &[u8],
    ) -> Result<Vec<String>, Self::ParseError> {
        if parts.status.is_success() {
            Ok(granted_privileges(body))
        } else {
            Err(parts.status.into())
        }
    }
}

/// What a calendar takes: its supported-calendar-component-set, as the
/// component names. libdav reads a property's text, and this one has none.
struct Components<'a> {
    href: &'a str,
}

/// The component names in a PROPFIND answer for the component set. Empty
/// when the server did not say.
fn supported_components(body: &[u8]) -> Vec<String> {
    let mut reader = quick_xml::Reader::from_reader(body);
    let mut inside = false;
    let mut found = Vec::new();
    loop {
        use quick_xml::events::Event;
        match reader.read_event() {
            Ok(event @ (Event::Start(_) | Event::Empty(_))) => {
                let opens = matches!(event, Event::Start(_));
                let (Event::Start(e) | Event::Empty(e)) = event else {
                    continue;
                };
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if name == "supported-calendar-component-set" {
                    inside = opens;
                } else if inside && name == "comp" {
                    if let Some(value) = e
                        .attributes()
                        .flatten()
                        .find(|a| a.key.local_name().as_ref() == b"name")
                        .and_then(|a| String::from_utf8(a.value.into_owned()).ok())
                    {
                        found.push(value.trim().to_ascii_uppercase());
                    }
                }
            }
            Ok(Event::End(e)) if e.local_name().as_ref() == b"supported-calendar-component-set" => {
                inside = false;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    found
}

impl DavRequest for Components<'_> {
    type Response = Vec<String>;
    type ParseError = ParseResponseError;
    type Error<E> = libdav::dav::WebDavError<E>;

    fn prepare_request(&self, base_url: Uri) -> Result<Request<String>, http::Error> {
        Request::builder()
            .method(http::Method::from_bytes(b"PROPFIND")?)
            .uri(make_relative_url(base_url, self.href)?)
            .header("Depth", "0")
            .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(
                concat!(
                    r#"<?xml version="1.0" encoding="utf-8"?>"#,
                    r#"<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">"#,
                    r#"<D:prop><C:supported-calendar-component-set/></D:prop></D:propfind>"#
                )
                .to_string(),
            )
    }

    fn parse_response(
        &self,
        parts: &http::response::Parts,
        body: &[u8],
    ) -> Result<Vec<String>, Self::ParseError> {
        if parts.status.is_success() {
            Ok(supported_components(body))
        } else {
            Err(parts.status.into())
        }
    }
}

/// MKCALENDAR (RFC 4791 section 5.3.1), with a name, a colour and events
/// only. libdav has Extended MKCOL instead; this uses its request trait so it
/// goes through the same transport and checks.
struct MkCalendar<'a> {
    href: &'a str,
    name: &'a str,
    color: Option<&'a str>,
}

fn xml_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

impl DavRequest for MkCalendar<'_> {
    type Response = ();
    type ParseError = ParseResponseError;
    type Error<E> = libdav::dav::WebDavError<E>;

    fn prepare_request(&self, base_url: Uri) -> Result<Request<String>, http::Error> {
        let color = self
            .color
            .map(|c| format!("<A:calendar-color>{}</A:calendar-color>", xml_text(c)))
            .unwrap_or_default();
        let body = format!(
            concat!(
                r#"<?xml version="1.0" encoding="utf-8"?>"#,
                r#"<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">"#,
                "<D:set><D:prop><D:displayname>{}</D:displayname>{}",
                r#"<C:supported-calendar-component-set><C:comp name="VEVENT"/><C:comp name="VTODO"/></C:supported-calendar-component-set>"#,
                "</D:prop></D:set></C:mkcalendar>"
            ),
            xml_text(self.name),
            color
        );
        Request::builder()
            .method(http::Method::from_bytes(b"MKCALENDAR")?)
            .uri(make_relative_url(base_url, self.href)?)
            .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(body)
    }

    fn parse_response(
        &self,
        parts: &http::response::Parts,
        _body: &[u8],
    ) -> Result<(), Self::ParseError> {
        if parts.status.is_success() {
            Ok(())
        } else {
            Err(parts.status.into())
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    pub href: String,
    pub name: Option<String>,
    pub color: Option<String>,
    pub description: Option<String>,
    pub order: Option<i64>,
    pub sync_token: Option<String>,
    pub supports_sync: bool,
    pub etag: Option<String>,
    /// The server says this account may read the collection and not change
    /// it: a calendar someone shared to look at, a subscribed one, a
    /// company address book.
    pub read_only: bool,
    /// What a calendar takes ("VEVENT", "VTODO"), when the server says
    /// (supported-calendar-component-set, RFC 4791 section 5.2.3). Empty:
    /// not said, and so any. iCloud keeps tasks in calendars of their own
    /// that refuse events.
    pub components: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    pub href: String,
    pub etag: Option<String>,
}

/// One part of a sync-collection answer.
struct SyncPart {
    token: String,
    truncated: bool,
    changed: Vec<Listed>,
    deleted: Vec<String>,
}

/// Parts of one sync-collection answer asked for before the rest is left for
/// the next sync.
const MAX_SYNC_PARTS: usize = 20;

/// Whether a sync-collection answer says there is more (RFC 6578 section
/// 3.6): a response with no properties whose own status is 507. libdav drops
/// that response, so it is looked for here.
fn answered_in_part(body: &[u8]) -> bool {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_reader(body);
    let mut path: Vec<Vec<u8>> = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => path.push(e.local_name().as_ref().to_ascii_lowercase()),
            Ok(Event::End(_)) => {
                path.pop();
            }
            Ok(Event::Text(text)) => {
                let in_response_status = path.len() >= 2
                    && path[path.len() - 1] == b"status"
                    && path[path.len() - 2] == b"response";
                if in_response_status
                    && String::from_utf8_lossy(text.as_ref())
                        .split_whitespace()
                        .nth(1)
                        == Some("507")
                {
                    return true;
                }
            }
            Ok(Event::Eof) | Err(_) => return false,
            _ => {}
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub full: bool,
    pub token: Option<String>,
    pub changed: Vec<Listed>,
    pub deleted: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Fetched {
    pub href: String,
    pub etag: Option<String>,
    pub data: Option<String>,
    pub status: Option<u16>,
}

/// The kinds of failure the UI says something specific about.
fn status_error(status: StatusCode) -> Result<(), MailError> {
    match status {
        StatusCode::UNAUTHORIZED => Err(MailError::new(
            "auth",
            "The server did not accept the username or password",
        )),
        StatusCode::FORBIDDEN => Err(MailError::new("forbidden", "The server refused this")),
        StatusCode::NOT_FOUND | StatusCode::GONE => Err(MailError::new(
            "missing",
            "That item is no longer on the server",
        )),
        StatusCode::PRECONDITION_FAILED => Err(MailError::new(
            "conflict",
            "It was changed somewhere else first. Your change was not saved.",
        )),
        StatusCode::INSUFFICIENT_STORAGE => {
            Err(MailError::new("quota", "The server has no room for this"))
        }
        StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED => Err(MailError::new(
            "unsupported",
            "The server does not support this",
        )),
        _ => Ok(()),
    }
}

/// The addresses discovery stopped at with kind "moved" in the last two
/// minutes. The user is only asked about one of these (dav_use_moved), so the
/// page cannot put up the question for an address of its own choosing.
fn moved_to() -> &'static std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>> {
    static MOVED: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    > = std::sync::OnceLock::new();
    MOVED.get_or_init(Default::default)
}

const MOVED_FOR: Duration = Duration::from_secs(120);

fn note_moved(url: &str) {
    let mut moved = moved_to().lock().unwrap_or_else(|e| e.into_inner());
    moved.retain(|_, at| at.elapsed() < MOVED_FOR);
    moved.insert(url.to_string(), std::time::Instant::now());
}

/// Whether discovery just stopped at `url` because it asked for the password.
pub fn was_moved_to(url: &str) -> bool {
    moved_to()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(url)
        .is_some_and(|at| at.elapsed() < MOVED_FOR)
}

/// Providers whose calendar and contacts servers send each account on to a
/// host of its own under the same domain, which asks for the same password.
const SAME_PROVIDER: &[&str] = &["icloud.com"];

/// Where one account's password may go: only the server the user entered,
/// and whether that server has asked for it yet.
#[derive(Clone)]
struct Challenged {
    entered: Origin,
    asked: Arc<std::sync::atomic::AtomicBool>,
}

impl Challenged {
    fn new(entered: Origin) -> Self {
        Self {
            entered,
            asked: Arc::default(),
        }
    }

    /// The entered server, or another host of the same provider that it
    /// hands accounts to (iCloud sends caldav.icloud.com on to the account's
    /// own p07-caldav.icloud.com). A fixed list: a domain's own hosts are not
    /// all its owner's (a shared hosting domain), so this is never worked out.
    fn allows(&self, origin: &Origin) -> bool {
        if origin == &self.entered {
            return true;
        }
        origin.port == 443
            && self.entered.port == 443
            && SAME_PROVIDER.iter().any(|domain| {
                let within = |host: &str| host == *domain || host.ends_with(&format!(".{domain}"));
                within(&self.entered.host) && within(&origin.host)
            })
    }

    fn has(&self, origin: &Origin) -> bool {
        self.allows(origin) && self.asked.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn add(&self, origin: &Origin) {
        if self.allows(origin) {
            self.asked.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

/// A copy of a request, to send it a second time with the password.
fn copy_request(request: &Request<String>) -> Result<Request<String>, MailError> {
    let mut copy = Request::builder()
        .method(request.method().clone())
        .uri(request.uri().clone())
        .version(request.version());
    for (name, value) in request.headers() {
        copy = copy.header(name, value);
    }
    copy.body(request.body().clone())
        .map_err(|_| MailError::input("That request could not be repeated"))
}

/// Send a request, giving the password only to the server the user entered,
/// and only once it asks for it.
///
/// The first request goes without credentials; a 401 means the server wants
/// them, and the request is sent again with them. Discovery tries addresses
/// the user may not control: a bare domain's web host (often a site builder
/// or a parking page), its well-known paths, and wherever those redirect.
/// Sending the mail password to each of them up front would hand it to
/// whoever runs that web server. Once the entered server answered 401, later
/// requests to it carry the password from the start.
///
/// Another host reached by a redirect, or named as a home, gets requests
/// without the password. If it asks for one, this stops with kind "moved"
/// and that address, so the user can choose to use it instead: a redirect
/// from a parked domain to a host that answers 401 would otherwise collect
/// the password.
async fn send_signed_in(
    connect: &Connect,
    pool: &Pool,
    authorization: &str,
    challenged: &Challenged,
    allow_local: bool,
    origin: &Origin,
    request: Request<String>,
) -> Result<(http::response::Parts, Bytes), MailError> {
    let link = Link {
        connect,
        pool,
        allow_local,
    };
    if challenged.has(origin) {
        return send(&link, Some(authorization), origin, request).await;
    }
    let again = copy_request(&request)?;
    let (parts, body) = send(&link, None, origin, request).await?;
    if parts.status != StatusCode::UNAUTHORIZED {
        return Ok((parts, body));
    }
    if !challenged.allows(origin) {
        let path = again.uri().path();
        let url = format!(
            "https://{}{}",
            origin.authority(),
            if path.is_empty() { "/" } else { path }
        );
        note_moved(&url);
        return Err(MailError::moved(url));
    }
    challenged.add(origin);
    send(&link, Some(authorization), origin, again).await
}

/// How `send` reaches a host.
struct Link<'a> {
    connect: &'a Connect,
    pool: &'a Pool,
    allow_local: bool,
}

type Sender = hyper::client::conn::http1::SendRequest<Full<Bytes>>;

/// An open connection to a host, with the task that drives it.
struct Open {
    sender: Sender,
    driver: tokio::task::JoinHandle<()>,
    since: std::time::Instant,
}

impl Drop for Open {
    fn drop(&mut self) {
        // Ending the driver closes the connection.
        self.driver.abort();
    }
}

/// How long an unused connection is kept. Servers commonly close theirs
/// after 5 to 60 seconds; a sync is many requests in a row, then nothing
/// for minutes.
const KEEP_OPEN: Duration = Duration::from_secs(30);
/// Connections kept per host. A sync sends one request at a time.
const KEEP_PER_HOST: usize = 2;

/// Connections an account keeps open between requests, by host. Each
/// request used to open its own, which is a TCP and TLS handshake every
/// time: a sync of ten calendars was more than twenty of them.
#[derive(Clone, Default)]
struct Pool(Arc<std::sync::Mutex<std::collections::HashMap<Origin, Vec<Open>>>>);

impl Pool {
    fn take(&self, origin: &Origin) -> Option<Open> {
        let mut kept = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let list = kept.get_mut(origin)?;
        while let Some(open) = list.pop() {
            if open.since.elapsed() < KEEP_OPEN && !open.sender.is_closed() {
                return Some(open);
            }
        }
        None
    }

    fn put(&self, origin: &Origin, mut open: Open) {
        if open.sender.is_closed() {
            return;
        }
        open.since = std::time::Instant::now();
        let mut kept = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let list = kept.entry(origin.clone()).or_default();
        if list.len() < KEEP_PER_HOST {
            list.push(open);
        }
    }

    /// Close every kept connection (they may be dead after sleep).
    fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

async fn open_connection(link: &Link<'_>, origin: &Origin) -> Result<Open, MailError> {
    let stream = (link.connect)(origin.host.clone(), origin.port, link.allow_local).await?;
    let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|e| MailError::new("network", e.to_string()))?;
    let driver = tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(Open {
        sender,
        driver,
        since: std::time::Instant::now(),
    })
}

/// A kept connection that is still usable, or a new one.
async fn ready_connection(link: &Link<'_>, origin: &Origin) -> Result<(Open, bool), MailError> {
    while let Some(mut open) = link.pool.take(origin) {
        // A connection the server closed while it was kept fails here,
        // before anything is sent on it.
        if open.sender.ready().await.is_ok() {
            return Ok((open, true));
        }
    }
    Ok((open_connection(link, origin).await?, false))
}

/// Send one request to `origin` and read the whole reply.
async fn send(
    link: &Link<'_>,
    authorization: Option<&str>,
    origin: &Origin,
    request: Request<String>,
) -> Result<(http::response::Parts, Bytes), MailError> {
    // libdav builds the URI from the base it was given; refuse anything else.
    let target = Origin::of(request.uri())?;
    if &target != origin {
        return Err(MailError::new(
            "forbidden",
            "That server is not this account's",
        ));
    }
    let path = request
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let (mut parts, body) = request.into_parts();
    parts.uri = path
        .parse()
        .map_err(|_| MailError::input("That is not a valid path"))?;
    let host_header = origin.authority();
    parts.headers.insert(
        header::HOST,
        host_header
            .parse()
            .map_err(|_| MailError::input("That is not a valid server name"))?,
    );
    if let Some(authorization) = authorization {
        parts.headers.insert(
            header::AUTHORIZATION,
            authorization
                .parse()
                .map_err(|_| MailError::input("The username or password is not valid"))?,
        );
    }
    parts.headers.insert(
        header::USER_AGENT,
        http::HeaderValue::from_static("ForwardEmail"),
    );
    let request = Request::from_parts(parts, body);
    let full = |request: Request<String>| request.map(|body| Full::new(Bytes::from(body)));

    let exchange = async {
        let (mut open, kept) = ready_connection(link, origin).await?;
        // A kept connection can still be closed by the server just as the
        // request goes out. Every request here is safe to send again (a
        // create carries If-None-Match, a change carries the etag it was
        // based on), so it is, once, on a new connection.
        let again = if kept {
            Some(copy_request(&request)?)
        } else {
            None
        };
        let response: Response<hyper::body::Incoming> =
            match open.sender.send_request(full(request)).await {
                Ok(response) => response,
                Err(_) if again.is_some() => {
                    open = open_connection(link, origin).await?;
                    open.sender
                        .send_request(full(again.expect("checked above")))
                        .await
                        .map_err(|e| MailError::new("network", e.to_string()))?
                }
                Err(e) => return Err(MailError::new("network", e.to_string())),
            };
        let (parts, body) = response.into_parts();
        let body = Limited::new(body, MAX_REPLY_BYTES)
            .collect()
            .await
            .map_err(|_| MailError::new("server", "The server's reply was too large or cut off"))?
            .to_bytes();
        link.pool.put(origin, open);
        Ok::<_, MailError>((parts, body))
    };
    tokio::time::timeout(REQUEST_TIMEOUT, exchange)
        .await
        .map_err(|_| MailError::timeout("waiting for the calendar server"))?
}

/// The hrefs inside `property` in a PROPFIND answer, as the server wrote them.
/// libdav decodes one before it reads it as an address, and then refuses a
/// path with a space in it (a Nextcloud user name can have one).
fn property_hrefs(body: &[u8], property: &str) -> Vec<String> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_reader(body);
    let mut path: Vec<Vec<u8>> = Vec::new();
    let mut text = String::new();
    let mut found = Vec::new();
    loop {
        let event = reader.read_event();
        let in_href = path.len() >= 2
            && path[path.len() - 1] == b"href"
            && path[path.len() - 2] == property.as_bytes();
        match event {
            Ok(Event::Start(e)) => path.push(e.local_name().as_ref().to_vec()),
            Ok(Event::End(_)) => {
                if in_href {
                    let href = std::mem::take(&mut text);
                    if !href.trim().is_empty() {
                        found.push(href.trim().to_string());
                    }
                }
                path.pop();
            }
            Ok(Event::Text(part)) if in_href => {
                text.push_str(&String::from_utf8_lossy(part.as_ref()));
            }
            Ok(Event::CData(part)) if in_href => {
                text.push_str(&String::from_utf8_lossy(part.as_ref()));
            }
            Ok(Event::GeneralRef(reference)) if in_href => {
                if let Ok(Some(character)) = reference.resolve_char_ref() {
                    text.push(character);
                } else if let Some(character) = reference
                    .decode()
                    .ok()
                    .and_then(|name| quick_xml::escape::resolve_predefined_entity(&name))
                {
                    text.push_str(character);
                }
            }
            Ok(Event::Eof) | Err(_) => return found,
            _ => {}
        }
    }
}

/// PROPFIND for an href-valued property at `uri`, following redirects to
/// other https hosts. Returns the hrefs and every host the request reached.
async fn find_hrefs(
    connect: &Connect,
    pool: &Pool,
    authorization: &str,
    challenged: &Challenged,
    allow_local: bool,
    uri: &Uri,
    property: &libdav::PropertyName<'_, '_>,
) -> Result<(Vec<Uri>, Origin), MailError> {
    let mut current = uri.clone();
    for _ in 0..=MAX_REDIRECTS {
        let origin = Origin::of(&current)?;
        let path = current.path().to_string();
        let request = FindPropertyHrefs::new(&path, property);
        let prepared = request
            .prepare_request(origin.base())
            .map_err(|e| MailError::new("input", e.to_string()))?;
        let (parts, body) = send_signed_in(
            connect,
            pool,
            authorization,
            challenged,
            allow_local,
            &origin,
            prepared,
        )
        .await?;
        if parts.status.is_redirection() {
            let location = parts
                .headers
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    MailError::new("server", "The server sent a redirect with nowhere to go")
                })?;
            current = resolve_location(&current, location)?;
            continue;
        }
        status_error(parts.status)?;
        let hrefs = property_hrefs(&body, property.name());
        if hrefs.is_empty() {
            // Not named: libdav tells why, when the server said.
            request.parse_response(&parts, &body).map_err(|e| {
                let kind = match e {
                    ParseResponseError::BadStatusCode(StatusCode::NOT_FOUND) => "missing",
                    _ => "server",
                };
                MailError::new(kind, e.to_string())
            })?;
        }
        let hrefs = hrefs
            .iter()
            .map(|href| href.parse::<Uri>())
            .collect::<Result<_, _>>()
            .map_err(|_| {
                MailError::new("server", "The server named an address that is not valid")
            })?;
        return Ok((hrefs, origin));
    }
    Err(MailError::new(
        "server",
        "The server redirected too many times",
    ))
}

/// A Location header against the URI it answered. Only https is followed.
fn resolve_location(base: &Uri, location: &str) -> Result<Uri, MailError> {
    let next = if location.starts_with('/') {
        let origin = Origin::of(base)?;
        let mut parts = origin.base().into_parts();
        parts.path_and_query = Some(location.parse().map_err(|_| {
            MailError::new("server", "The server sent a redirect that is not valid")
        })?);
        Uri::from_parts(parts)
            .map_err(|_| MailError::new("server", "The server sent a redirect that is not valid"))?
    } else {
        location
            .parse::<Uri>()
            .map_err(|_| MailError::new("server", "The server sent a redirect that is not valid"))?
    };
    Origin::of(&next)?;
    Ok(next)
}

/// Turn an href found in a reply into a home on a checked host.
fn home_from(found: &Uri, answered: &Origin) -> Result<Home, MailError> {
    let origin = if found.authority().is_some() {
        Origin::of(found)?
    } else {
        answered.clone()
    };
    // Decoded the way libdav gives the hrefs of what is inside it.
    let mut path = normalise_percent_encoded(found.path())
        .map_err(|e| MailError::new("server", e.to_string()))?
        .into_owned();
    if !path.ends_with('/') {
        path.push('/');
    }
    Ok(Home { origin, path })
}

/// Sign in and find the principal and its calendar and address book homes.
///
/// With `only`, just that home is looked for, and finding none is an error.
/// Calendars and address books are often on different hosts (Forward Email
/// has caldav.forwardemail.net and carddav.forwardemail.net), so each is
/// opened from its own address.
pub async fn discover(
    settings: &DavSettings,
    connect: Connect,
    only: Option<Kind>,
) -> Result<DavAccount, MailError> {
    settings.validate()?;
    let authorization = settings.authorization();
    let pool = Pool::default();
    let allow_local = settings.allow_local;
    let start = settings.start()?;
    let challenged = Challenged::new(Origin::of(&start)?);

    // The principal: at the address given, then at the well-known paths of
    // its host when the address was just a host (RFC 6764 section 5).
    let mut candidates = vec![start.clone()];
    if matches!(start.path(), "" | "/") {
        let well_known: &[&str] = match only {
            Some(Kind::Calendar) => &["/.well-known/caldav"],
            Some(Kind::Contacts) => &["/.well-known/carddav"],
            None => &["/.well-known/caldav", "/.well-known/carddav"],
        };
        for path in well_known {
            candidates.push(resolve_location(&start, path)?);
        }
    }
    let mut principal: Option<(Uri, Origin)> = None;
    let mut last_error = None;
    for candidate in &candidates {
        match find_hrefs(
            &connect,
            &pool,
            &authorization,
            &challenged,
            allow_local,
            candidate,
            &names::CURRENT_USER_PRINCIPAL,
        )
        .await
        {
            Ok((hrefs, origin)) => {
                if let Some(href) = hrefs.into_iter().next() {
                    principal = Some((href, origin));
                    break;
                }
            }
            // A wrong password will not get better at the next address.
            Err(err) if matches!(err.kind, "auth" | "tls" | "local" | "moved") => return Err(err),
            Err(err) => last_error = Some(err),
        }
    }
    let (principal, answered) = principal.ok_or_else(|| {
        let none = MailError::new(
            "unsupported",
            match only {
                Some(Kind::Calendar) => "No calendar server was found there",
                Some(Kind::Contacts) => "No contacts server was found there",
                None => "No calendar or contacts server was found there",
            },
        );
        match last_error {
            // A 404 at every address means there is no such server there,
            // not that something was deleted.
            Some(err) if err.kind != "missing" => err,
            _ => none,
        }
    })?;
    let principal_home = home_from(&principal, &answered)?;
    let not_valid = || MailError::new("server", "The server named a principal that is not valid");
    // The principal is asked for its homes as the server spelled it, then
    // the way a collection is spelled (decoded, with a closing slash). A
    // principal need not be a collection: Google names ".../user%40host/user"
    // and has nothing at ".../user@host/user/", so only the second way found
    // no calendars there.
    let mut principal_parts = principal_home.origin.base().into_parts();
    principal_parts.path_and_query = Some(principal.path().parse().map_err(|_| not_valid())?);
    let as_named = Uri::from_parts(principal_parts).map_err(|_| not_valid())?;
    let as_collection = make_relative_url(principal_home.origin.base(), &principal_home.path)
        .map_err(|_| not_valid())?;
    let mut principal_uris = vec![as_named];
    if principal_uris[0] != as_collection {
        principal_uris.push(as_collection);
    }

    let mut account = DavAccount {
        authorization,
        challenged,
        allow_local,
        connect,
        pool,
        calendars: None,
        contacts: None,
    };
    // Why a home could not be asked for. Not the same as there being none.
    let mut failed = None;
    for (kind, property) in [
        (Kind::Calendar, &names::CALENDAR_HOME_SET),
        (Kind::Contacts, &names::ADDRESSBOOK_HOME_SET),
    ] {
        if only.is_some_and(|only| only != kind) {
            continue;
        }
        for principal_uri in &principal_uris {
            match find_hrefs(
                &account.connect,
                &account.pool,
                &account.authorization,
                &account.challenged,
                allow_local,
                principal_uri,
                property,
            )
            .await
            {
                Ok((hrefs, origin)) => {
                    if let Some(href) = hrefs.first() {
                        let home = Some(home_from(href, &origin)?);
                        match kind {
                            Kind::Calendar => account.calendars = home,
                            Kind::Contacts => account.contacts = home,
                        }
                    }
                    break;
                }
                // Nothing at this spelling: the other one is asked.
                Err(err) if err.kind == "missing" => {}
                Err(err) => {
                    failed = Some(err);
                    break;
                }
            }
        }
    }
    if account.calendars.is_none() && account.contacts.is_none() {
        if let Some(err) = failed {
            return Err(err);
        }
    }
    match only {
        Some(kind) => {
            account.home(kind)?;
        }
        None if account.calendars.is_none() && account.contacts.is_none() => {
            return Err(MailError::new(
                "unsupported",
                "The server has no calendars or address books for this account",
            ));
        }
        None => {}
    }
    Ok(account)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(url: &str) -> DavSettings {
        DavSettings {
            url: url.to_string(),
            username: "u".into(),
            password: "p".into(),
            auth: DavAuth::Password,
            trusted_cert: None,
            allow_local: false,
        }
    }

    #[test]
    fn an_ipv6_server_address_is_written_back_with_its_brackets() {
        // Typed by the user, or in a redirect's Location: either used to
        // abort the app while the base address was built.
        for (typed, base) in [
            ("https://[2001:db8::7]/dav/", "https://[2001:db8::7]/"),
            (
                "https://[2001:db8::7]:8443/dav/",
                "https://[2001:db8::7]:8443/",
            ),
            (
                "https://[::ffff:203.0.113.9]/",
                "https://[::ffff:203.0.113.9]/",
            ),
        ] {
            let origin = Origin::of(&typed.parse().unwrap()).unwrap();
            assert_eq!(origin.base().to_string(), base);
        }
        let origin = Origin::of(&"https://[2001:db8::7]:8443/".parse().unwrap()).unwrap();
        // Connecting and checking the certificate use the bare address.
        assert_eq!(origin.host, "2001:db8::7");
        assert_eq!(origin.authority(), "[2001:db8::7]:8443");
        let origin = Origin::of(&"https://dav.example.com:8443/".parse().unwrap()).unwrap();
        assert_eq!(origin.authority(), "dav.example.com:8443");
    }

    #[test]
    fn an_answer_given_in_parts_is_told_from_a_whole_one() {
        // RFC 6578 section 3.6, example from the RFC.
        let part = br#"<?xml version="1.0" encoding="utf-8" ?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>http://webdav.example.com/home/cyrusdaboo/collection/1.ics</D:href>
    <D:propstat><D:prop><D:getetag>"00001-abcd1"</D:getetag></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
  <D:response>
    <D:href>http://webdav.example.com/home/cyrusdaboo/collection/</D:href>
    <D:status>HTTP/1.1 507 Insufficient Storage</D:status>
    <D:error><D:number-of-matches-within-limits/></D:error>
  </D:response>
  <D:sync-token>http://example.com/ns/sync/1233</D:sync-token>
</D:multistatus>"#;
        assert!(answered_in_part(part));

        // A deleted item has its own 404 status; that is not "more to come".
        let whole = br#"<d:multistatus xmlns:d="DAV:">
<d:response><d:href>/dav/cal/ada/work/gone.ics</d:href>
<d:status>HTTP/1.1 404 Not Found</d:status></d:response>
<d:response><d:href>/dav/cal/ada/work/kept.ics</d:href><d:propstat><d:prop>
<d:getetag>"2"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:sync-token>http://radicale.org/ns/sync/9</d:sync-token></d:multistatus>"#;
        assert!(!answered_in_part(whole));
        // A property the server cannot give, as a propstat status.
        let property = br#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/a.ics</d:href>
<d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 507 Insufficient Storage</d:status>
</d:propstat></d:response></d:multistatus>"#;
        assert!(!answered_in_part(property));
    }

    #[test]
    fn a_shared_calendar_that_may_only_be_read_is_read_only() {
        // Nextcloud, for a calendar shared without "can edit".
        let shared = br#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
 <d:response>
  <d:href>/remote.php/dav/calendars/ada/team_shared_by_grace/</d:href>
  <d:propstat>
   <d:prop>
    <d:current-user-privilege-set>
     <d:privilege><d:read/></d:privilege>
     <d:privilege><d:read-acl/></d:privilege>
     <d:privilege><d:read-current-user-privilege-set/></d:privilege>
     <d:privilege><cal:read-free-busy/></d:privilege>
    </d:current-user-privilege-set>
   </d:prop>
   <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
 </d:response>
</d:multistatus>"#;
        let granted = granted_privileges(shared);
        assert_eq!(
            granted,
            [
                "read",
                "read-acl",
                "read-current-user-privilege-set",
                "read-free-busy"
            ]
        );
        assert!(is_read_only(&granted));
    }

    #[test]
    fn a_calendar_of_ones_own_is_not_read_only() {
        // Radicale, for the owner: other prefixes, and the broad privileges.
        let own = br#"<multistatus xmlns="DAV:"><response><href>/ada/work/</href><propstat><prop>
<current-user-privilege-set><privilege><read /></privilege><privilege><all /></privilege>
<privilege><write /></privilege><privilege><write-properties /></privilege>
<privilege><write-content /></privilege></current-user-privilege-set>
</prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>"#;
        assert!(!is_read_only(&granted_privileges(own)));
        // May add items but not change the collection itself.
        assert!(!is_read_only(&["read".to_string(), "bind".to_string()]));
    }

    #[test]
    fn a_server_that_does_not_say_is_not_taken_for_read_only() {
        let silent = br#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/cal/</D:href>
<D:propstat><D:prop><D:current-user-privilege-set/></D:prop>
<D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response></D:multistatus>"#;
        assert_eq!(granted_privileges(silent), Vec::<String>::new());
        assert!(!is_read_only(&[]));
        assert!(!is_read_only(&granted_privileges(b"not xml at all <")));
    }

    #[test]
    fn an_address_has_to_be_https() {
        assert!(settings("https://dav.example.com/").validate().is_ok());
        assert!(settings("dav.example.com").validate().is_ok());
        assert_eq!(
            settings("http://dav.example.com/")
                .validate()
                .unwrap_err()
                .kind,
            "input"
        );
        assert_eq!(
            settings("https://user:pw@dav.example.com/")
                .validate()
                .unwrap_err()
                .kind,
            "input"
        );
        assert_eq!(
            settings("https://exa mple.com/")
                .validate()
                .unwrap_err()
                .kind,
            "input"
        );
    }

    #[test]
    fn a_request_sent_again_with_the_password_is_the_same_request() {
        let first = Request::builder()
            .method(http::Method::from_bytes(b"PROPFIND").unwrap())
            .uri("https://dav.example.com/.well-known/caldav")
            .header("Depth", "0")
            .header(header::CONTENT_TYPE, "application/xml")
            .body("<propfind/>".to_string())
            .unwrap();
        let again = copy_request(&first).unwrap();
        assert_eq!(again.method(), first.method());
        assert_eq!(again.uri(), first.uri());
        assert_eq!(again.headers(), first.headers());
        assert_eq!(again.body(), first.body());
        // Neither carries a password; send() adds it only after a 401.
        assert!(again.headers().get(header::AUTHORIZATION).is_none());
    }

    #[test]
    fn only_the_entered_server_is_given_the_password() {
        let here = Origin {
            host: "dav.example.com".into(),
            port: 443,
        };
        let elsewhere = Origin {
            host: "collector.example".into(),
            port: 443,
        };
        let challenged = Challenged::new(here.clone());
        assert!(!challenged.has(&here));
        challenged.add(&here);
        assert!(challenged.has(&here));
        // Clones of an account share what was learned.
        assert!(challenged.clone().has(&here));
        // Another host asking does not make it one the password goes to.
        challenged.add(&elsewhere);
        assert!(!challenged.has(&elsewhere));
    }

    #[test]
    fn reads_what_a_calendar_takes() {
        let body = br#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/cal/tasks/</d:href><d:propstat><d:prop><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#;
        assert_eq!(supported_components(body), vec!["VTODO".to_string()]);
        let both = br#"<m xmlns:c="urn:ietf:params:xml:ns:caldav"><c:supported-calendar-component-set><c:comp name="vevent"/><c:comp name="VTODO"></c:comp></c:supported-calendar-component-set><c:comp name="VJOURNAL"/></m>"#;
        assert_eq!(
            supported_components(both),
            vec!["VEVENT".to_string(), "VTODO".to_string()]
        );
        assert!(supported_components(b"<m/>").is_empty());
    }

    // iCloud hands each account on to a server of its own under icloud.com;
    // only that fixed provider list is followed, never a look-alike.
    #[test]
    fn icloud_hands_the_account_on_within_icloud_com() {
        let origin = |host: &str| Origin {
            host: host.into(),
            port: 443,
        };
        let challenged = Challenged::new(origin("caldav.icloud.com"));
        assert!(challenged.allows(&origin("p07-caldav.icloud.com")));
        assert!(!challenged.allows(&origin("icloud.com.example")));
        assert!(!challenged.allows(&origin("evilicloud.com")));
        let other = Challenged::new(origin("dav.example.com"));
        assert!(!other.allows(&origin("p07-caldav.icloud.com")));
    }

    #[test]
    fn a_line_break_in_the_password_is_refused() {
        let mut s = settings("https://dav.example.com/");
        s.password = "a\r\nb".into();
        assert!(s.validate().is_err());
    }

    fn account() -> DavAccount {
        DavAccount {
            authorization: String::new(),
            challenged: Challenged::new(Origin {
                host: "dav.example.com".into(),
                port: 443,
            }),
            allow_local: false,
            connect: connect_for(&settings("dav.example.com")),
            pool: Pool::default(),
            calendars: Some(Home {
                origin: Origin {
                    host: "dav.example.com".into(),
                    port: 443,
                },
                path: "/dav/cal/ada/".into(),
            }),
            contacts: None,
        }
    }

    #[test]
    fn a_path_with_a_space_is_written_into_each_request() {
        let base = || Uri::from_static("https://dav.example.com/");
        let href = "/cal/team_shared_by_Ada Lovelace/";
        let written = "/cal/team_shared_by_Ada%20Lovelace/";
        let asked = Privileges { href }.prepare_request(base()).unwrap();
        assert_eq!(asked.uri().path(), written);
        let asked = Components { href }.prepare_request(base()).unwrap();
        assert_eq!(asked.uri().path(), written);
        let made = MkCalendar {
            href,
            name: "Team",
            color: None,
        };
        assert_eq!(made.prepare_request(base()).unwrap().uri().path(), written);
    }

    #[test]
    fn reads_the_address_in_a_property_as_the_server_wrote_it() {
        let body =
            br#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response>
<d:href>/p/other/</d:href><d:propstat><d:prop><c:calendar-home-set>
<d:href>/cal/Ada%20Lovelace/a&amp;b/</d:href></c:calendar-home-set></d:prop>
<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#;
        let hrefs = property_hrefs(body, "calendar-home-set");
        assert_eq!(hrefs, ["/cal/Ada%20Lovelace/a&b/"]);
        let answered = account().calendars.unwrap().origin;
        let home = home_from(&hrefs[0].parse().unwrap(), &answered).unwrap();
        assert_eq!(home.path, "/cal/Ada Lovelace/a&b/");
        assert!(property_hrefs(body, "addressbook-home-set").is_empty());
        assert!(property_hrefs(b"not xml <", "calendar-home-set").is_empty());
    }

    #[test]
    fn only_hrefs_inside_the_home_are_accepted() {
        let a = account();
        assert!(a.inside(Kind::Calendar, "/dav/cal/ada/work/x.ics").is_ok());
        for bad in [
            "/dav/cal/bob/work/x.ics",
            "/dav/cal/ada/../bob/x.ics",
            "/dav/cal/ada/./x.ics",
            // The same steps written with percent signs.
            "/dav/cal/ada/%2e%2e/bob/x.ics",
            "/dav/cal/ada/%2E./bob/x.ics",
            "/dav/cal/ada/.%2e/bob/x.ics",
            "/dav/cal/ada/%2e/x.ics",
            // A slash or backslash that only appears once decoded.
            "/dav/cal/ada/..%2fbob/x.ics",
            "/dav/cal/ada/x%2F..%2Fy.ics",
            "/dav/cal/ada/%2e%2e%5cbob",
            "dav/cal/ada/x.ics",
            "/dav/cal/ada/x.ics?a=1",
            "/dav/cal/ada/x.ics\r\nX: y",
            "https://evil.example/dav/cal/ada/x.ics",
        ] {
            assert!(a.inside(Kind::Calendar, bad).is_err(), "{bad}");
        }
        // A name that only has dots or escapes in it is an ordinary name.
        for fine in [
            "/dav/cal/ada/work/a..b.ics",
            "/dav/cal/ada/work/...ics",
            "/dav/cal/ada/work/x%20y.ics",
            "/dav/cal/ada/work/%2e%2e%2e",
            "/dav/cal/ada/work/100%.ics",
            "/dav/cal/ada/work/a%2Fb.ics",
            "/dav/cal/ada/work/%C3%A9t%C3%A9.ics",
            "/dav/cal/ada/work/été%2.ics",
        ] {
            assert!(a.inside(Kind::Calendar, fine).is_ok(), "{fine}");
        }
        // No address book was found, so nothing is inside one.
        assert_eq!(
            a.inside(Kind::Contacts, "/dav/cal/ada/x.vcf")
                .unwrap_err()
                .kind,
            "unsupported"
        );
    }

    #[test]
    fn a_redirect_is_followed_only_to_https() {
        let base: Uri = "https://dav.example.com/.well-known/caldav"
            .parse()
            .unwrap();
        assert_eq!(
            resolve_location(&base, "/dav/").unwrap().to_string(),
            "https://dav.example.com/dav/"
        );
        assert_eq!(
            resolve_location(&base, "https://p52-caldav.icloud.com/1/")
                .unwrap()
                .host(),
            Some("p52-caldav.icloud.com")
        );
        assert!(resolve_location(&base, "http://dav.example.com/dav/").is_err());
        assert!(resolve_location(&base, "file:///etc/passwd").is_err());
    }

    #[test]
    fn a_home_on_another_host_keeps_that_host() {
        let answered = Origin {
            host: "caldav.icloud.com".into(),
            port: 443,
        };
        let moved: Uri = "https://p52-caldav.icloud.com:443/1234/calendars"
            .parse()
            .unwrap();
        let home = home_from(&moved, &answered).unwrap();
        assert_eq!(home.origin.host, "p52-caldav.icloud.com");
        assert_eq!(home.path, "/1234/calendars/");
        let relative: Uri = "/dav/cal/ada".parse().unwrap();
        assert_eq!(home_from(&relative, &answered).unwrap().origin, answered);
    }

    #[test]
    fn statuses_become_errors_the_ui_can_name() {
        assert_eq!(
            status_error(StatusCode::UNAUTHORIZED).unwrap_err().kind,
            "auth"
        );
        assert_eq!(
            status_error(StatusCode::PRECONDITION_FAILED)
                .unwrap_err()
                .kind,
            "conflict"
        );
        assert_eq!(
            status_error(StatusCode::NOT_FOUND).unwrap_err().kind,
            "missing"
        );
        assert!(status_error(StatusCode::MULTI_STATUS).is_ok());
    }
}
