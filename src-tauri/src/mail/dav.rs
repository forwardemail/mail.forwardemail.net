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
    Delete, FindPropertyHrefs, GetProperties, ListResources, PutResource, SetProperty,
    SyncCollection, SyncCollectionParseError,
};
use libdav::names;
use libdav::requests::DavRequest;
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

pub fn system_connect() -> Connect {
    Arc::new(|host, port, allow_local| {
        Box::pin(async move { net::connect_tls(&host, port, allow_local, None).await })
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
            && !href
                .split('/')
                .any(|segment| segment == ".." || segment == ".")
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
            out.push(Collection {
                read_only,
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
        let mut request = SyncCollection::new(href);
        if let Some(token) = token.filter(|t| !t.is_empty()) {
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
        let parsed = request.parse_response(&parts, &body);
        // A refused token comes back as 403 with a precondition, which is not
        // a sign-in problem; anything else 401 or 403 is.
        if !matches!(parsed, Err(SyncCollectionParseError::PreconditionFailed(_))) {
            status_error(parts.status)?;
        }
        match parsed {
            Ok(sync) => Ok(Changes {
                full: token.is_none_or(str::is_empty),
                token: Some(sync.new_sync_token),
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
            }),
            // An old token, or no sync support at all: list everything.
            Err(_) => {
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
        }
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
    type ParseError = libdav::requests::ParseResponseError;
    type Error<E> = libdav::dav::WebDavError<E>;

    fn prepare_request(&self, base_url: Uri) -> Result<Request<String>, http::Error> {
        let mut parts = base_url.into_parts();
        parts.path_and_query = Some(http::uri::PathAndQuery::try_from(self.href)?);
        Request::builder()
            .method(http::Method::from_bytes(b"PROPFIND")?)
            .uri(Uri::from_parts(parts)?)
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
    type ParseError = libdav::requests::ParseResponseError;
    type Error<E> = libdav::dav::WebDavError<E>;

    fn prepare_request(&self, base_url: Uri) -> Result<Request<String>, http::Error> {
        let mut parts = base_url.into_parts();
        parts.path_and_query = Some(http::uri::PathAndQuery::try_from(self.href)?);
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
            .uri(Uri::from_parts(parts)?)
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
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    pub href: String,
    pub etag: Option<String>,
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

/// The hosts of one account that have asked for its password.
#[derive(Clone, Default)]
struct Challenged(Arc<std::sync::Mutex<std::collections::HashSet<Origin>>>);

impl Challenged {
    fn has(&self, origin: &Origin) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(origin)
    }

    fn add(&self, origin: &Origin) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(origin.clone());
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

/// Send a request, giving the password only to a host that asks for it.
///
/// The first request to a host goes without credentials; a 401 means the
/// host wants them, and the request is sent again with them. Discovery tries
/// addresses the user may not control: a bare domain's web host (often a site
/// builder or a parking page), its well-known paths, and wherever those
/// redirect. Sending the mail password to each of them up front would hand it
/// to whoever runs that web server. A host that answered 401 once is
/// remembered for the account, so later requests to it cost one round trip.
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
        let found = request
            .parse_response(&parts, &body)
            .map_err(|e| MailError::new("server", e.to_string()))?;
        return Ok((found.hrefs, origin));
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
    let mut path = found.path().to_string();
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
    let challenged = Challenged::default();
    let pool = Pool::default();
    let allow_local = settings.allow_local;
    let start = settings.start()?;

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
            Err(err) if err.kind == "auth" || err.kind == "tls" || err.kind == "local" => {
                return Err(err)
            }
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
    let principal_uri = {
        let mut parts = principal_home.origin.base().into_parts();
        parts.path_and_query = Some(principal_home.path.parse().map_err(|_| {
            MailError::new("server", "The server named a principal that is not valid")
        })?);
        Uri::from_parts(parts).map_err(|_| {
            MailError::new("server", "The server named a principal that is not valid")
        })?
    };

    let mut account = DavAccount {
        authorization,
        challenged,
        allow_local,
        connect,
        pool,
        calendars: None,
        contacts: None,
    };
    if only != Some(Kind::Contacts) {
        if let Ok((hrefs, origin)) = find_hrefs(
            &account.connect,
            &account.pool,
            &account.authorization,
            &account.challenged,
            allow_local,
            &principal_uri,
            &names::CALENDAR_HOME_SET,
        )
        .await
        {
            if let Some(href) = hrefs.first() {
                account.calendars = Some(home_from(href, &origin)?);
            }
        }
    }
    if only != Some(Kind::Calendar) {
        if let Ok((hrefs, origin)) = find_hrefs(
            &account.connect,
            &account.pool,
            &account.authorization,
            &account.challenged,
            allow_local,
            &principal_uri,
            &names::ADDRESSBOOK_HOME_SET,
        )
        .await
        {
            if let Some(href) = hrefs.first() {
                account.contacts = Some(home_from(href, &origin)?);
            }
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
    fn a_host_is_remembered_once_it_asked_for_the_password() {
        let challenged = Challenged::default();
        let here = Origin {
            host: "dav.example.com".into(),
            port: 443,
        };
        let elsewhere = Origin {
            host: "www.example.com".into(),
            port: 443,
        };
        assert!(!challenged.has(&here));
        challenged.add(&here);
        assert!(challenged.has(&here));
        assert!(!challenged.has(&elsewhere));
        // Clones of an account share what was learned.
        assert!(challenged.clone().has(&here));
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
            challenged: Challenged::default(),
            allow_local: false,
            connect: system_connect(),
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
    fn only_hrefs_inside_the_home_are_accepted() {
        let a = account();
        assert!(a.inside(Kind::Calendar, "/dav/cal/ada/work/x.ics").is_ok());
        for bad in [
            "/dav/cal/bob/work/x.ics",
            "/dav/cal/ada/../bob/x.ics",
            "/dav/cal/ada/./x.ics",
            "dav/cal/ada/x.ics",
            "/dav/cal/ada/x.ics?a=1",
            "/dav/cal/ada/x.ics\r\nX: y",
            "https://evil.example/dav/cal/ada/x.ics",
        ] {
            assert!(a.inside(Kind::Calendar, bad).is_err(), "{bad}");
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
