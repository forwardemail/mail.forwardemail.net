//! Finding a mail server's settings from an email address.
//!
//! The places asked, in order, stopping at the first that answers:
//!
//! 1. the domain's own settings file, at `https://autoconfig.<domain>/mail/config-v1.1.xml`
//!    and at `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`,
//!    the two places Thunderbird looks
//! 2. a provider known by the domain's mail exchanger (Forward Email, Google
//!    Workspace, Microsoft 365), whose settings are fixed: nothing is asked
//! 3. Thunderbird's public directory, `https://autoconfig.thunderbird.net/v1.1/<domain>`,
//!    and the directory again for the provider named by the mail exchanger
//! 4. the domain's SRV records (RFC 6186 and RFC 8314)
//!
//! Step 3 tells Mozilla the mail domain, never the address. The form says so
//! before the user asks for a lookup. The address itself goes only to
//! `autoconfig.<domain>`, which is there to be asked; the domain's web site
//! is asked for the file without it.
//!
//! Everything that asks only this computer's name resolver (the mail
//! exchanger and the service records) starts with step 1, and its answer is
//! kept for the step that needs it. The requests of one step go out
//! together, since each may take its whole time limit on a slow connection
//! or a host that does not answer. Within a step the preferred place is taken
//! as soon as it answers, without waiting for the others. The directory
//! still waits for step 1 and for the mail exchanger, so a domain that
//! publishes its own settings, or whose mail is on Forward Email, is never
//! reported to it.
//!
//! What comes back is a suggestion that fills an editable form. Nothing is
//! connected to and no password is sent until the user signs in. SRV comes
//! last because DNS answers are not signed: the form shows where a suggestion
//! came from so the user can check a server name found that way.
//!
//! The webview gives an address and nothing else. The hosts fetched from are
//! built here from the address's domain, always over HTTPS with the system's
//! certificate checks, with no redirects followed, a size limit and a short
//! timeout.

use std::time::Duration;

use quick_xml::events::Event;
use quick_xml::Reader;
use serde::Serialize;
use tokio::io::AsyncWriteExt;

use super::error::MailError;
use super::net;
use super::oauth::{read_answer, read_http};

const DIRECTORY_HOST: &str = "autoconfig.thunderbird.net";
const STEP_TIMEOUT: Duration = Duration::from_secs(6);
/// How long the domain's web site is given to answer for its settings file.
/// A slow or firewalled web server was the usual six-second stall. An HTTPS
/// fetch takes about five round trips (name, TCP, TLS, request); 3 s covers
/// them on a 600 ms satellite link, and a site that has not answered by then
/// on an ordinary connection is not going to. `autoconfig.<domain>`, which a
/// domain sets up for mail apps on purpose, keeps the full limit.
const WEB_SITE_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_FILE: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Server {
    pub host: String,
    pub port: u16,
    /// "tls" or "starttls". A server offered without either is not suggested.
    pub security: &'static str,
    pub username: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Found {
    /// Where the suggestion came from: "domain", "directory", "provider"
    /// or "dns".
    pub source: &'static str,
    pub imap: Option<Server>,
    pub smtp: Option<Server>,
}

/// The parts of an address, lower-cased domain. None when it is not an
/// address on a named domain.
pub fn split_address(email: &str) -> Option<(&str, String)> {
    let email = email.trim();
    let (local, domain) = email.rsplit_once('@')?;
    let domain = domain.to_ascii_lowercase();
    let named = domain.contains('.') && domain.parse::<std::net::IpAddr>().is_err();
    if local.is_empty()
        || local.len() > 64
        || local.chars().any(|c| c.is_whitespace() || c.is_control())
        || !named
        || !net::valid_host(&domain)
    {
        return None;
    }
    Some((local, domain))
}

fn fill(template: &str, email: &str, local: &str, domain: &str) -> String {
    template
        .replace("%EMAILADDRESS%", email)
        .replace("%EMAILLOCALPART%", local)
        .replace("%EMAILDOMAIN%", domain)
}

#[derive(Default)]
struct Entry {
    kind: String,
    host: String,
    port: String,
    socket: String,
    username: String,
}

impl Entry {
    fn server(&self, email: &str, local: &str, domain: &str) -> Option<Server> {
        let security = match self.socket.trim().to_ascii_uppercase().as_str() {
            "SSL" => "tls",
            "STARTTLS" => "starttls",
            _ => return None,
        };
        let host = fill(self.host.trim(), email, local, domain).to_ascii_lowercase();
        let port = self.port.trim().parse::<u16>().ok().filter(|p| *p != 0)?;
        if !net::valid_host(&host) {
            return None;
        }
        let username = fill(self.username.trim(), email, local, domain);
        Some(Server {
            host,
            port,
            security,
            username: if username.is_empty() {
                email.to_string()
            } else {
                username
            },
        })
    }
}

/// Read a settings file in Thunderbird's format. The first IMAP server and
/// the first SMTP server that use TLS are taken, in the order the file lists
/// them, which is the order the provider prefers.
pub fn parse(xml: &str, email: &str) -> Option<(Option<Server>, Option<Server>)> {
    let (local, domain) = split_address(email)?;
    let mut reader = Reader::from_str(xml);
    let mut imap = None;
    let mut smtp = None;
    let mut entry: Option<(bool, Entry)> = None;
    let mut field: Option<Vec<u8>> = None;
    // The text of the field being read. The reader hands it over in pieces
    // (text, then each `&amp;`-style reference on its own), so it is put
    // together here and taken when the field closes.
    let mut value = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(tag)) => {
                let name = tag.name().as_ref().to_vec();
                if name == b"incomingServer" || name == b"outgoingServer" {
                    let kind = tag
                        .attributes()
                        .flatten()
                        .find(|a| a.key.as_ref() == b"type")
                        .map(|a| String::from_utf8_lossy(&a.value).to_ascii_lowercase())
                        .unwrap_or_default();
                    entry = Some((
                        name == b"incomingServer",
                        Entry {
                            kind,
                            ..Entry::default()
                        },
                    ));
                } else if entry.is_some() {
                    field = Some(name);
                    value.clear();
                }
            }
            Ok(Event::Text(text)) if field.is_some() => {
                value.push_str(&text.decode().unwrap_or_default());
            }
            Ok(Event::GeneralRef(reference)) if field.is_some() => {
                if let Ok(Some(character)) = reference.resolve_char_ref() {
                    value.push(character);
                } else if let Some(text) = reference
                    .decode()
                    .ok()
                    .and_then(|name| quick_xml::escape::resolve_predefined_entity(&name))
                {
                    value.push_str(text);
                }
            }
            Ok(Event::End(tag)) => {
                let name = tag.name().as_ref().to_vec();
                if let (Some((_, entry)), Some(field)) = (entry.as_mut(), field.as_deref()) {
                    let slot = match field {
                        b"hostname" => Some(&mut entry.host),
                        b"port" => Some(&mut entry.port),
                        b"socketType" => Some(&mut entry.socket),
                        b"username" => Some(&mut entry.username),
                        _ => None,
                    };
                    // Only the first of each: a file may list several ways
                    // to sign in inside one server entry.
                    if let Some(slot) = slot.filter(|slot| slot.is_empty()) {
                        *slot = std::mem::take(&mut value);
                    }
                }
                if name == b"incomingServer" || name == b"outgoingServer" {
                    if let Some((incoming, done)) = entry.take() {
                        let server = done.server(email.trim(), local, &domain);
                        if incoming && done.kind == "imap" && imap.is_none() {
                            imap = server;
                        } else if !incoming && done.kind == "smtp" && smtp.is_none() {
                            smtp = server;
                        }
                    }
                }
                field = None;
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(_) => return None,
        }
    }
    if imap.is_none() && smtp.is_none() {
        return None;
    }
    Some((imap, smtp))
}

/// The domains to ask the directory about for a mail exchanger's name: its
/// last two labels and then its last three. `aspmx.l.google.com` gives
/// `google.com` and `l.google.com`; `mx.example.co.uk` gives `co.uk` (which
/// the directory does not know) and `example.co.uk`.
pub fn provider_domains(exchanger: &str, own_domain: &str) -> Vec<String> {
    let labels: Vec<&str> = exchanger
        .trim_end_matches('.')
        .split('.')
        .filter(|l| !l.is_empty())
        .collect();
    let mut out = Vec::new();
    for take in [2usize, 3] {
        if labels.len() > take {
            let candidate = labels[labels.len() - take..].join(".").to_ascii_lowercase();
            if candidate != own_domain && net::valid_host(&candidate) && !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

fn is_forward_email(exchanger: &str) -> bool {
    let exchanger = exchanger.trim_end_matches('.').to_ascii_lowercase();
    exchanger == "forwardemail.net" || exchanger.ends_with(".forwardemail.net")
}

/// Where an address's mail is handled, for the sign-in form to choose between
/// Forward Email's own sign-in and a custom server before any password is
/// typed.
#[derive(Serialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Route {
    ForwardEmail,
    Other,
    /// No answer: offline, the name lookup failed, or the domain has no mail
    /// exchanger. The form lets the user choose.
    Unknown,
}

/// Decide the route from the domain's mail exchanger alone. Only the
/// computer's own name resolver is asked: no settings file, no directory, so
/// a Forward Email user's domain goes nowhere else.
pub async fn route(email: &str, sources: &impl Sources) -> Route {
    let Some((_, domain)) = split_address(email.trim()) else {
        return Route::Unknown;
    };
    match sources.exchanger(&domain).await {
        Some(exchanger) if is_forward_email(&exchanger) => Route::ForwardEmail,
        Some(_) => Route::Other,
        None => Route::Unknown,
    }
}

/// Providers recognised from the mail exchanger alone, with no request made:
/// a custom domain whose mail is at Forward Email, Google Workspace or
/// Microsoft 365. The app's own list (src/backends/providers.ts) knows the
/// large providers by the address domain, before the engine is asked; this
/// one is here because only the engine sees the mail exchanger. Google's and
/// Microsoft's servers are the same as in that list, from the providers'
/// help pages (Google Workspace Admin Help, "Set up Gmail with a third-party
/// email client"; Microsoft, "POP3 and IMAP4 in Exchange Online").
fn known_provider(exchanger: &str, email: &str) -> Option<(Option<Server>, Option<Server>)> {
    let exchanger = exchanger.trim_end_matches('.').to_ascii_lowercase();
    let under = |domain: &str| {
        exchanger == domain
            || exchanger
                .strip_suffix(domain)
                .is_some_and(|rest| rest.ends_with('.'))
    };
    let ((imap, imap_port, imap_security), (smtp, smtp_port, smtp_security)) =
        if is_forward_email(&exchanger) {
            (
                ("imap.forwardemail.net", 993, "tls"),
                ("smtp.forwardemail.net", 465, "tls"),
            )
        } else if under("google.com") || under("googlemail.com") {
            (
                ("imap.gmail.com", 993, "tls"),
                ("smtp.gmail.com", 465, "tls"),
            )
        } else if under("outlook.com") {
            (
                ("outlook.office365.com", 993, "tls"),
                ("smtp.office365.com", 587, "starttls"),
            )
        } else {
            return None;
        };
    let server = |host: &str, port: u16, security: &'static str| Server {
        host: host.to_string(),
        port,
        security,
        username: email.to_string(),
    };
    Some((
        Some(server(imap, imap_port, imap_security)),
        Some(server(smtp, smtp_port, smtp_security)),
    ))
}

/// The outside world, as the search sees it. Tests answer from a script.
pub trait Sources {
    /// The body of `https://<host><path>` when the answer is 200.
    async fn fetch(&self, host: &str, path: &str) -> Option<String>;
    /// The preferred mail exchanger of a domain.
    async fn exchanger(&self, domain: &str) -> Option<String>;
    /// The preferred target and port of a service record.
    async fn service(&self, name: &str) -> Option<(String, u16)>;
    /// The text records at a name, each as one string.
    async fn text(&self, name: &str) -> Vec<String>;
}

/// Two places asked together, the first preferred: its answer is taken as
/// soon as it has one, without waiting for the second, and the second's is
/// used only when the first has none.
async fn preferred<T>(
    first: impl std::future::Future<Output = Option<T>>,
    second: impl std::future::Future<Output = Option<T>>,
) -> Option<T> {
    tokio::pin!(first, second);
    let mut other: Option<Option<T>> = None;
    loop {
        tokio::select! {
            biased;
            found = &mut first => {
                return match (found, other) {
                    (Some(found), _) => Some(found),
                    (None, Some(other)) => other,
                    (None, None) => second.await,
                };
            }
            found = &mut second, if other.is_none() => other = Some(found),
        }
    }
}

/// Wait for `main`, moving `side` along meanwhile. Its answer is kept in
/// `kept` if it comes first, for whoever needs it next.
async fn meanwhile<T, S, F: std::future::Future<Output = S>>(
    main: impl std::future::Future<Output = T>,
    mut side: std::pin::Pin<&mut F>,
    kept: &mut Option<S>,
) -> T {
    tokio::pin!(main);
    loop {
        tokio::select! {
            biased;
            done = &mut main => return done,
            found = side.as_mut(), if kept.is_none() => *kept = Some(found),
        }
    }
}

/// What `side` answered, kept or still to come.
async fn answer_of<S, F: std::future::Future<Output = S>>(
    side: std::pin::Pin<&mut F>,
    kept: Option<S>,
) -> S {
    match kept {
        Some(answer) => answer,
        None => side.await,
    }
}

pub async fn find(email: &str, sources: &impl Sources) -> Option<Found> {
    let email = email.trim();
    let (_, domain) = split_address(email)?;
    let found = |source, (imap, smtp)| Found { source, imap, smtp };
    let settings = |xml: Option<String>| xml.and_then(|xml| parse(&xml, email));

    // The domain's own file, in the two places it may be. The mail exchanger
    // and the service records are looked up meanwhile: they ask only this
    // computer's name resolver, and the steps after this one need them. A
    // file that is found does not wait for them.
    let own_host = format!("autoconfig.{domain}");
    let own_path = format!("/mail/config-v1.1.xml?emailaddress={}", query_value(email));
    let own_file = preferred(
        async {
            if !net::valid_host(&own_host) {
                return None;
            }
            settings(sources.fetch(&own_host, &own_path).await)
        },
        async {
            let site = sources.fetch(&domain, "/.well-known/autoconfig/mail/config-v1.1.xml");
            settings(tokio::time::timeout(WEB_SITE_TIMEOUT, site).await.ok()?)
        },
    );
    let lookup = sources.exchanger(&domain);
    let services = async {
        tokio::join!(
            service_server(
                sources,
                &domain,
                email,
                &[("_imaps", "tls"), ("_imap", "starttls")],
            ),
            service_server(
                sources,
                &domain,
                email,
                &[("_submissions", "tls"), ("_submission", "starttls")],
            ),
        )
    };
    tokio::pin!(lookup, services);
    let mut looked_up = None;
    let mut by_dns = None;
    let own = meanwhile(
        meanwhile(own_file, lookup.as_mut(), &mut looked_up),
        services.as_mut(),
        &mut by_dns,
    )
    .await;
    if let Some(servers) = own {
        return Some(found("domain", servers));
    }
    let exchanger = meanwhile(
        answer_of(lookup.as_mut(), looked_up),
        services.as_mut(),
        &mut by_dns,
    )
    .await;

    // A provider known by its mail exchanger is answered here, and the
    // directory is told nothing about the domain (a Forward Email user's
    // above all).
    if let Some(servers) = exchanger
        .as_deref()
        .and_then(|exchanger| known_provider(exchanger, email))
    {
        return Some(found("provider", servers));
    }

    // The directory, about the domain and about its provider.
    let providers = exchanger
        .as_deref()
        .map(|exchanger| provider_domains(exchanger, &domain))
        .unwrap_or_default();
    let directory = |name: Option<&String>| {
        let path = name.map(|name| format!("/v1.1/{name}"));
        async move {
            match path {
                Some(path) => settings(sources.fetch(DIRECTORY_HOST, &path).await),
                None => None,
            }
        }
    };
    let listed = preferred(
        async { directory(Some(&domain)).await.map(|s| ("directory", s)) },
        async {
            preferred(directory(providers.first()), directory(providers.get(1)))
                .await
                .map(|s| ("provider", s))
        },
    );
    if let Some((source, servers)) = meanwhile(listed, services.as_mut(), &mut by_dns).await {
        return Some(found(source, servers));
    }

    let (imap, smtp) = answer_of(services.as_mut(), by_dns).await;
    if imap.is_some() || smtp.is_some() {
        return Some(found("dns", (imap, smtp)));
    }
    None
}

/// The first of `services` the domain offers, asked about together and
/// taken in the order given.
async fn service_server(
    sources: &impl Sources,
    domain: &str,
    email: &str,
    services: &[(&str, &'static str); 2],
) -> Option<Server> {
    let ask = |(service, security): (&str, &'static str)| {
        let name = format!("{service}._tcp.{domain}.");
        async move {
            let (target, port) = sources.service(&name).await?;
            let host = target.trim_end_matches('.').to_ascii_lowercase();
            // A target of "." says the service is not offered.
            if host.is_empty() || port == 0 || !net::valid_host(&host) {
                return None;
            }
            Some(Server {
                host,
                port,
                security,
                username: email.to_string(),
            })
        }
    };
    preferred(ask(services[0]), ask(services[1])).await
}

/// Suggested calendar (CalDAV) and contacts (CardDAV) server addresses.
/// They are looked up apart because they are often on different hosts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DavFound {
    /// "provider" or "dns".
    pub source: &'static str,
    pub caldav: Option<String>,
    pub carddav: Option<String>,
}

/// Suggest the calendar and contacts servers for an address: a provider
/// recognised from the domain's mail exchanger, then the domain's
/// `_caldavs._tcp` and `_carddavs._tcp` records (RFC 6764 section 3). Only
/// DNS is asked; nothing is fetched and the directory is not told anything.
/// Plain `_caldav._tcp` records are not used, since the engine only speaks
/// HTTPS to these servers.
pub async fn find_dav(email: &str, sources: &impl Sources) -> Option<DavFound> {
    let (_, domain) = split_address(email.trim())?;
    if let Some(exchanger) = sources.exchanger(&domain).await {
        if is_forward_email(&exchanger) {
            return Some(DavFound {
                source: "provider",
                caldav: Some("https://caldav.forwardemail.net".to_string()),
                carddav: Some("https://carddav.forwardemail.net".to_string()),
            });
        }
    }
    let caldav = dav_service(sources, &format!("_caldavs._tcp.{domain}.")).await;
    let carddav = dav_service(sources, &format!("_carddavs._tcp.{domain}.")).await;
    if caldav.is_none() && carddav.is_none() {
        return None;
    }
    Some(DavFound {
        source: "dns",
        caldav,
        carddav,
    })
}

async fn dav_service(sources: &impl Sources, name: &str) -> Option<String> {
    // The service record says which host, and a text record beside it may
    // say where on that host ("path=/dav/", RFC 6764 section 4). Asked for
    // together: the second is only used with the first.
    let (service, texts) = tokio::join!(sources.service(name), sources.text(name));
    let (target, port) = service?;
    let host = target.trim_end_matches('.').to_ascii_lowercase();
    // A target of "." says the service is not offered.
    if host.is_empty() || port == 0 || !net::valid_host(&host) {
        return None;
    }
    let path = texts
        .iter()
        .find_map(|text| dav_path(text))
        .unwrap_or_default();
    Some(if port == 443 {
        format!("https://{host}{path}")
    } else {
        format!("https://{host}:{port}{path}")
    })
}

/// The path out of a text record of the form "path=/dav/". Only a plain
/// path is taken: it becomes part of an address the user is shown and may
/// send a password to, so nothing that could turn it into another address
/// (a host, a query, a step up a folder) is let through.
fn dav_path(text: &str) -> Option<String> {
    let path = text.trim().strip_prefix("path=")?;
    let plain = path.starts_with('/')
        && !path.starts_with("//")
        && path.len() <= 255
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-._~%+@".contains(&b))
        && !path.split('/').any(|piece| piece == ".." || piece == ".");
    (plain && path != "/").then(|| path.to_string())
}

fn query_value(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// One GET, answered with the body when the status is 200. A redirect is not
/// followed.
async fn get<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    mut stream: S,
    host: &str,
    path: &str,
) -> Result<Option<String>, MailError> {
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nAccept: text/xml, application/xml\r\nUser-Agent: ForwardEmail\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await?;
    stream.flush().await?;
    // (until the answer is whole: a server that closes without the TLS
    // closing message is not an error, see read_http)
    let raw = read_http(&mut stream, MAX_FILE).await?;
    let (status, body) = read_answer(&raw)?;
    if status != 200 {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&body).into_owned()))
}

/// The network and the system's DNS settings.
pub struct Live {
    resolver: Option<hickory_resolver::TokioResolver>,
}

impl Live {
    pub fn new() -> Self {
        // Not on iOS: its DNS settings cannot be read (see system_dns), and
        // the code that reads them elsewhere is not built there.
        #[cfg(target_os = "ios")]
        let resolver = None;
        #[cfg(not(target_os = "ios"))]
        let resolver = hickory_resolver::Resolver::builder_tokio()
            .and_then(|builder| builder.build())
            .ok();
        Self { resolver }
    }

    /// The records that answer one question, or none.
    async fn records(
        &self,
        name: String,
        kind: hickory_resolver::proto::rr::RecordType,
    ) -> Vec<hickory_resolver::proto::rr::Record> {
        let Some(resolver) = self.resolver.as_ref() else {
            return system_dns::records(name, kind).await;
        };
        match tokio::time::timeout(STEP_TIMEOUT, resolver.lookup(name, kind)).await {
            Ok(Ok(lookup)) => lookup.answers().to_vec(),
            _ => Vec::new(),
        }
    }
}

/// Where the DNS settings cannot be read. iOS keeps them from apps (there is
/// no resolv.conf, and the store macOS has answers nothing), so no resolver
/// could be built there and every lookup came back empty: no provider was
/// found from an address. The system's DNS service is asked instead
/// (DNSServiceQueryRecord), which follows a VPN or a profile's DNS. Asking
/// the network's DNS server directly, as res_query does, makes iOS ask the
/// user to allow devices on the local network.
mod system_dns {
    use hickory_resolver::proto::rr::{Record, RecordType};

    /// The answer section of a DNS message.
    #[cfg(any(target_os = "ios", test))]
    pub(super) fn answers(raw: &[u8]) -> Vec<Record> {
        hickory_resolver::proto::op::Message::from_vec(raw)
            .map(|message| message.answers)
            .unwrap_or_default()
    }

    /// A DNS answer message for `name` holding these records' data, which is
    /// what the system hands over one record at a time.
    #[cfg(any(target_os = "ios", test))]
    pub(super) fn message(name: &str, kind: u16, data: &[Vec<u8>]) -> Option<Vec<u8>> {
        let mut owner = Vec::new();
        for label in name.split('.').filter(|label| !label.is_empty()) {
            let length = u8::try_from(label.len()).ok().filter(|n| *n <= 63)?;
            owner.push(length);
            owner.extend_from_slice(label.as_bytes());
        }
        owner.push(0);
        let count = u16::try_from(data.len()).ok()?;
        // id, flags (an answer, recursion wanted and available), no question
        let mut raw = vec![0, 0, 0x81, 0x80, 0, 0];
        raw.extend_from_slice(&count.to_be_bytes());
        raw.extend_from_slice(&[0, 0, 0, 0]);
        for record in data {
            raw.extend_from_slice(&owner);
            raw.extend_from_slice(&kind.to_be_bytes());
            raw.extend_from_slice(&[0, 1, 0, 0, 0, 0]); // class IN, no time to live
            raw.extend_from_slice(&u16::try_from(record.len()).ok()?.to_be_bytes());
            raw.extend_from_slice(record);
        }
        Some(raw)
    }

    #[cfg(target_os = "ios")]
    pub(super) async fn records(name: String, kind: RecordType) -> Vec<Record> {
        let kind = u16::from(kind);
        let question = name.clone();
        let asked = tokio::task::spawn_blocking(move || service::ask(&question, kind));
        match asked.await {
            Ok(Some(data)) => message(&name, kind, &data)
                .map(|raw| answers(&raw))
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    #[cfg(not(target_os = "ios"))]
    pub(super) async fn records(_name: String, _kind: RecordType) -> Vec<Record> {
        Vec::new()
    }

    #[cfg(target_os = "ios")]
    mod service {
        use std::ffi::{c_char, c_int, c_void, CString};
        use std::time::Instant;

        type Reply = unsafe extern "C" fn(
            *mut c_void,
            u32,
            u32,
            i32,
            *const c_char,
            u16,
            u16,
            u16,
            *const u8,
            u32,
            *mut c_void,
        );
        #[repr(C)]
        struct PollFd {
            fd: c_int,
            events: i16,
            revents: i16,
        }
        extern "C" {
            fn DNSServiceQueryRecord(
                service: *mut *mut c_void,
                flags: u32,
                interface: u32,
                name: *const c_char,
                kind: u16,
                class: u16,
                reply: Reply,
                context: *mut c_void,
            ) -> i32;
            fn DNSServiceRefSockFD(service: *mut c_void) -> c_int;
            fn DNSServiceProcessResult(service: *mut c_void) -> i32;
            fn DNSServiceRefDeallocate(service: *mut c_void);
            fn poll(fds: *mut PollFd, count: u32, milliseconds: c_int) -> c_int;
        }
        const MORE_COMING: u32 = 0x1;
        // Say so when there is no such record instead of waiting for one,
        // and give up by itself.
        const RETURN_INTERMEDIATES: u32 = 0x1000;
        const TIMEOUT: u32 = 0x10000;
        const INTERNET: u16 = 1;
        const READABLE: i16 = 0x1;

        struct Heard {
            data: Vec<Vec<u8>>,
            done: bool,
        }

        unsafe extern "C" fn heard(
            _service: *mut c_void,
            flags: u32,
            _interface: u32,
            error: i32,
            _name: *const c_char,
            _kind: u16,
            _class: u16,
            length: u16,
            data: *const u8,
            _ttl: u32,
            context: *mut c_void,
        ) {
            // SAFETY: the context is the Heard that ask() below owns for as
            // long as the service is alive, and the data is `length` bytes
            // for the length of this call.
            let heard = unsafe { &mut *context.cast::<Heard>() };
            if error == 0 && !data.is_null() {
                heard.data.push(
                    unsafe { std::slice::from_raw_parts(data, usize::from(length)) }.to_vec(),
                );
            }
            if error != 0 || flags & MORE_COMING == 0 {
                heard.done = true;
            }
        }

        /// The data of each record that answers, or None when nothing did.
        pub(super) fn ask(name: &str, kind: u16) -> Option<Vec<Vec<u8>>> {
            let name = CString::new(name).ok()?;
            let mut heard_so_far = Heard {
                data: Vec::new(),
                done: false,
            };
            let mut service: *mut c_void = std::ptr::null_mut();
            // SAFETY: the name is a C string, and the context outlives the
            // service, which is released before this function returns.
            let started = unsafe {
                DNSServiceQueryRecord(
                    &mut service,
                    TIMEOUT | RETURN_INTERMEDIATES,
                    0,
                    name.as_ptr(),
                    kind,
                    INTERNET,
                    heard,
                    std::ptr::addr_of_mut!(heard_so_far).cast(),
                )
            };
            if started != 0 || service.is_null() {
                return None;
            }
            let until = Instant::now() + super::super::STEP_TIMEOUT;
            // SAFETY: the service is alive until it is released below.
            let socket = unsafe { DNSServiceRefSockFD(service) };
            while !heard_so_far.done && Instant::now() < until {
                let mut wait = PollFd {
                    fd: socket,
                    events: READABLE,
                    revents: 0,
                };
                // SAFETY: one descriptor, ours.
                let ready = unsafe { poll(&mut wait, 1, 250) };
                if ready > 0 && unsafe { DNSServiceProcessResult(service) } != 0 {
                    break;
                }
                if ready < 0 {
                    break;
                }
            }
            // SAFETY: released once, and not used after.
            unsafe { DNSServiceRefDeallocate(service) };
            (!heard_so_far.data.is_empty()).then_some(heard_so_far.data)
        }
    }
}

impl Sources for Live {
    async fn fetch(&self, host: &str, path: &str) -> Option<String> {
        let exchange = async {
            let stream = net::connect_tls(host, 443, false, None).await?;
            get(stream, host, path).await
        };
        tokio::time::timeout(STEP_TIMEOUT, exchange)
            .await
            .ok()?
            .ok()?
    }

    async fn exchanger(&self, domain: &str) -> Option<String> {
        use hickory_resolver::proto::rr::{RData, RecordType};
        self.records(format!("{domain}."), RecordType::MX)
            .await
            .iter()
            .filter_map(|record| match &record.data {
                RData::MX(mx) => Some((mx.preference, mx.exchange.to_ascii())),
                _ => None,
            })
            .min_by_key(|(preference, _)| *preference)
            .map(|(_, name)| name)
    }

    async fn service(&self, name: &str) -> Option<(String, u16)> {
        use hickory_resolver::proto::rr::{RData, RecordType};
        self.records(name.to_string(), RecordType::SRV)
            .await
            .iter()
            .filter_map(|record| match &record.data {
                RData::SRV(srv) => Some((srv.priority, srv.target.to_ascii(), srv.port)),
                _ => None,
            })
            .min_by_key(|(priority, _, _)| *priority)
            .map(|(_, target, port)| (target, port))
    }

    async fn text(&self, name: &str) -> Vec<String> {
        use hickory_resolver::proto::rr::{RData, RecordType};
        self.records(name.to_string(), RecordType::TXT)
            .await
            .iter()
            .filter_map(|record| match &record.data {
                RData::TXT(txt) => Some(
                    txt.txt_data
                        .iter()
                        .map(|part| String::from_utf8_lossy(part))
                        .collect::<String>(),
                ),
                _ => None,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tokio::io::AsyncReadExt;

    // A field's text arrives in pieces around each `&…;` reference; all of
    // it is the value, not only the piece before the first reference.
    #[test]
    fn a_field_with_character_references_is_read_whole() {
        let xml = r#"<clientConfig><emailProvider id="example.org">
            <incomingServer type="imap">
              <hostname>imap.example.org</hostname><port>993</port>
              <socketType>SSL</socketType>
              <username>team&amp;sales&#64;example.org</username>
            </incomingServer>
          </emailProvider></clientConfig>"#;
        let (imap, _) = parse(xml, "someone@example.org").unwrap();
        let imap = imap.unwrap();
        assert_eq!(imap.host, "imap.example.org");
        assert_eq!(imap.port, 993);
        assert_eq!(imap.username, "team&sales@example.org");
    }

    // What the system's resolver hands back on iOS is a raw DNS message.
    #[test]
    fn the_answers_of_a_raw_dns_message_are_read() {
        use hickory_resolver::proto::op::{Message, OpCode};
        use hickory_resolver::proto::rr::{rdata::MX, Name, RData, Record};
        let name = Name::from_ascii("example.org.").unwrap();
        let mut message = Message::response(7, OpCode::Query);
        for (preference, host) in [(20, "backup.example.net."), (10, "mx.example.net.")] {
            message.add_answer(Record::from_rdata(
                name.clone(),
                300,
                RData::MX(MX::new(preference, Name::from_ascii(host).unwrap())),
            ));
        }
        // Records one at a time, as the system gives them, read the same.
        let one_by_one = system_dns::message(
            "example.org.",
            15,
            &[
                [&[0u8, 20][..], b"\x06backup\x07example\x03net\x00"].concat(),
                [&[0u8, 10][..], b"\x02mx\x07example\x03net\x00"].concat(),
            ],
        )
        .unwrap();
        assert_eq!(
            system_dns::answers(&one_by_one).len(),
            2,
            "a message made from record data is read"
        );
        assert!(system_dns::message(&"a".repeat(64), 15, &[]).is_none());
        let records = system_dns::answers(&one_by_one);
        let found: Vec<(u16, String)> = records
            .iter()
            .filter_map(|record| match &record.data {
                RData::MX(mx) => Some((mx.preference, mx.exchange.to_ascii())),
                _ => None,
            })
            .collect();
        assert_eq!(
            found,
            vec![
                (20, "backup.example.net.".to_string()),
                (10, "mx.example.net.".to_string())
            ]
        );
        // Not a DNS message, or one cut short: no records, no panic.
        assert!(system_dns::answers(b"").is_empty());
        assert!(system_dns::answers(&message.to_vec().unwrap()[..20]).is_empty());
    }

    // Shaped like the entry Thunderbird's directory serves for a large
    // provider: several incoming servers, a POP3 one, and more than one way
    // to sign in on each.
    const PROVIDER_FILE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="bigmail.example">
    <domain>bigmail.example</domain>
    <displayName>Big Mail &amp; Co</displayName>
    <incomingServer type="pop3">
      <hostname>pop.bigmail.example</hostname>
      <port>995</port>
      <socketType>SSL</socketType>
      <username>%EMAILADDRESS%</username>
      <authentication>password-cleartext</authentication>
    </incomingServer>
    <incomingServer type="imap">
      <hostname>imap.bigmail.example</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <username>%EMAILADDRESS%</username>
      <authentication>OAuth2</authentication>
      <authentication>password-cleartext</authentication>
    </incomingServer>
    <incomingServer type="imap">
      <hostname>imap.bigmail.example</hostname>
      <port>143</port>
      <socketType>STARTTLS</socketType>
      <username>%EMAILADDRESS%</username>
      <authentication>password-cleartext</authentication>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>smtp.bigmail.example</hostname>
      <port>587</port>
      <socketType>STARTTLS</socketType>
      <username>%EMAILLOCALPART%</username>
      <authentication>password-cleartext</authentication>
    </outgoingServer>
    <documentation url="https://bigmail.example/help">
      <descr lang="en">How to set up a mail app</descr>
    </documentation>
  </emailProvider>
</clientConfig>"#;

    fn server(host: &str, port: u16, security: &'static str, username: &str) -> Server {
        Server {
            host: host.into(),
            port,
            security,
            username: username.into(),
        }
    }

    #[test]
    fn reads_the_first_imap_and_smtp_servers_and_fills_in_the_username() {
        let (imap, smtp) = parse(PROVIDER_FILE, "Ana.Silva@bigmail.example").unwrap();
        assert_eq!(
            imap,
            Some(server(
                "imap.bigmail.example",
                993,
                "tls",
                "Ana.Silva@bigmail.example"
            ))
        );
        assert_eq!(
            smtp,
            Some(server("smtp.bigmail.example", 587, "starttls", "Ana.Silva"))
        );
    }

    #[test]
    fn a_server_without_tls_is_never_suggested() {
        let xml = r#"<clientConfig version="1.1"><emailProvider id="old.example">
            <incomingServer type="imap"><hostname>mail.old.example</hostname><port>143</port>
              <socketType>plain</socketType><username>%EMAILADDRESS%</username></incomingServer>
            <incomingServer type="imap"><hostname>mail.old.example</hostname><port>993</port>
              <socketType>SSL</socketType><username>%EMAILADDRESS%</username></incomingServer>
            <outgoingServer type="smtp"><hostname>mail.old.example</hostname><port>25</port>
              <socketType>plain</socketType><username>%EMAILADDRESS%</username></outgoingServer>
            </emailProvider></clientConfig>"#;
        let (imap, smtp) = parse(xml, "sam@old.example").unwrap();
        assert_eq!(
            imap,
            Some(server("mail.old.example", 993, "tls", "sam@old.example"))
        );
        assert_eq!(smtp, None);
    }

    #[test]
    fn a_host_name_that_is_not_one_is_dropped() {
        for host in [
            "imap.example.com/steal",
            "imap.example.com:993",
            "https://imap.example.com",
            "user@imap.example.com",
            "",
        ] {
            let xml = format!(
                r#"<clientConfig><emailProvider id="x"><incomingServer type="imap">
                <hostname>{host}</hostname><port>993</port><socketType>SSL</socketType>
                </incomingServer></emailProvider></clientConfig>"#
            );
            assert_eq!(parse(&xml, "sam@example.com"), None, "{host}");
        }
    }

    #[test]
    fn the_domain_placeholder_works_in_a_host_name() {
        let xml = r#"<clientConfig><emailProvider id="x"><incomingServer type="imap">
            <hostname>imap.%EMAILDOMAIN%</hostname><port>993</port><socketType>SSL</socketType>
            </incomingServer></emailProvider></clientConfig>"#;
        let (imap, _) = parse(xml, "sam@Example.com").unwrap();
        assert_eq!(
            imap,
            Some(server("imap.example.com", 993, "tls", "sam@Example.com"))
        );
    }

    #[test]
    fn a_page_that_is_not_a_settings_file_gives_nothing() {
        assert_eq!(
            parse("<html><body>Not found</body></html>", "a@b.example"),
            None
        );
        assert_eq!(parse("<clientConfig><emailProvider", "a@b.example"), None);
        assert_eq!(parse("", "a@b.example"), None);
    }

    #[test]
    fn only_an_address_on_a_named_domain_is_looked_up() {
        assert_eq!(
            split_address(" sam@Example.COM "),
            Some(("sam", "example.com".to_string()))
        );
        for bad in [
            "sam",
            "@example.com",
            "sam@",
            "sam@localhost",
            "sam@192.0.2.1",
            "sam@example.com/path",
            "sam smith@example.com",
            "sam@exa mple.com",
        ] {
            assert_eq!(split_address(bad), None, "{bad}");
        }
    }

    #[test]
    fn provider_domains_come_from_the_end_of_the_exchanger_name() {
        assert_eq!(
            provider_domains("aspmx.l.google.com.", "smallshop.example"),
            vec!["google.com", "l.google.com"]
        );
        assert_eq!(
            provider_domains("mx.mailhost.co.uk", "smallshop.example"),
            vec!["co.uk", "mailhost.co.uk"]
        );
        // The domain's own name was already asked about.
        assert_eq!(
            provider_domains("mail.smallshop.example", "smallshop.example"),
            Vec::<String>::new()
        );
    }

    #[derive(Default)]
    struct Script {
        files: HashMap<String, String>,
        exchangers: HashMap<String, String>,
        services: HashMap<String, (String, u16)>,
        texts: HashMap<String, Vec<String>>,
        asked: Mutex<Vec<String>>,
    }

    impl Script {
        fn file(mut self, address: &str, xml: &str) -> Self {
            self.files.insert(address.into(), xml.into());
            self
        }
        fn exchanger(mut self, domain: &str, host: &str) -> Self {
            self.exchangers.insert(domain.into(), host.into());
            self
        }
        fn service(mut self, name: &str, host: &str, port: u16) -> Self {
            self.services.insert(name.into(), (host.into(), port));
            self
        }
        fn text(mut self, name: &str, value: &str) -> Self {
            self.texts
                .entry(name.into())
                .or_default()
                .push(value.into());
            self
        }
        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl Sources for Script {
        async fn fetch(&self, host: &str, path: &str) -> Option<String> {
            let address = format!("{host}{path}");
            self.asked.lock().unwrap().push(address.clone());
            self.files.get(&address).cloned()
        }
        async fn exchanger(&self, domain: &str) -> Option<String> {
            self.asked.lock().unwrap().push(format!("MX {domain}"));
            self.exchangers.get(domain).cloned()
        }
        async fn service(&self, name: &str) -> Option<(String, u16)> {
            self.asked.lock().unwrap().push(format!("SRV {name}"));
            self.services.get(name).cloned()
        }
        async fn text(&self, name: &str) -> Vec<String> {
            self.asked
                .lock()
                .unwrap()
                .push(format!("SRV {name} (text)"));
            self.texts.get(name).cloned().unwrap_or_default()
        }
    }

    fn file_for(host: &str) -> String {
        format!(
            r#"<clientConfig><emailProvider id="x">
            <incomingServer type="imap"><hostname>imap.{host}</hostname><port>993</port>
              <socketType>SSL</socketType><username>%EMAILADDRESS%</username></incomingServer>
            <outgoingServer type="smtp"><hostname>smtp.{host}</hostname><port>465</port>
              <socketType>SSL</socketType><username>%EMAILADDRESS%</username></outgoingServer>
            </emailProvider></clientConfig>"#
        )
    }

    #[tokio::test]
    async fn a_domain_that_publishes_its_own_settings_is_not_reported_to_the_directory() {
        let script = Script::default().file(
            "autoconfig.smallshop.example/mail/config-v1.1.xml?emailaddress=kim%40smallshop.example",
            &file_for("smallshop.example"),
        );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "domain");
        assert_eq!(found.imap.unwrap().host, "imap.smallshop.example");
        assert_eq!(found.smtp.unwrap().port, 465);
        // The domain's own hosts and this computer's name resolver, and
        // nothing else: not the directory.
        for asked in script.asked() {
            assert!(
                asked.starts_with("autoconfig.smallshop.example/")
                    || asked.starts_with("smallshop.example/")
                    || asked == "MX smallshop.example"
                    || asked.starts_with("SRV ") && asked.ends_with("._tcp.smallshop.example."),
                "{asked}"
            );
        }
    }

    #[tokio::test]
    async fn the_file_on_the_domains_web_site_is_found_and_not_told_the_address() {
        let script = Script::default().file(
            "smallshop.example/.well-known/autoconfig/mail/config-v1.1.xml",
            &file_for("smallshop.example"),
        );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "domain");
        assert_eq!(found.imap.unwrap().host, "imap.smallshop.example");
        for asked in script.asked() {
            assert!(
                !asked.starts_with("autoconfig.thunderbird.net"),
                "the directory was asked: {asked}"
            );
            if asked.starts_with("smallshop.example/") {
                assert!(!asked.contains("kim"), "{asked}");
            }
        }
    }

    #[tokio::test]
    async fn the_settings_host_wins_over_the_web_site_and_the_directory_over_a_provider() {
        let script = Script::default()
            .file(
                "autoconfig.smallshop.example/mail/config-v1.1.xml?emailaddress=kim%40smallshop.example",
                &file_for("first.example"),
            )
            .file(
                "smallshop.example/.well-known/autoconfig/mail/config-v1.1.xml",
                &file_for("second.example"),
            );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.imap.unwrap().host, "imap.first.example");

        let script = Script::default()
            .exchanger("smallshop.example", "mx1.bigmail.example.")
            .file(
                "autoconfig.thunderbird.net/v1.1/smallshop.example",
                &file_for("listed.example"),
            )
            .file(
                "autoconfig.thunderbird.net/v1.1/bigmail.example",
                PROVIDER_FILE,
            );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "directory");
        assert_eq!(found.imap.unwrap().host, "imap.listed.example");
    }

    #[tokio::test]
    async fn a_place_that_answers_is_not_held_up_by_the_ones_asked_with_it() {
        // The settings host answers at once. The domain's web site and the
        // name lookup never do, as when a firewall drops the connection.
        struct Stuck(String);
        impl Sources for Stuck {
            async fn fetch(&self, host: &str, _path: &str) -> Option<String> {
                if host.starts_with("autoconfig.") {
                    return Some(self.0.clone());
                }
                std::future::pending().await
            }
            async fn exchanger(&self, _domain: &str) -> Option<String> {
                std::future::pending().await
            }
            async fn service(&self, _name: &str) -> Option<(String, u16)> {
                std::future::pending().await
            }
            async fn text(&self, _name: &str) -> Vec<String> {
                Vec::new()
            }
        }
        let found = tokio::time::timeout(
            Duration::from_secs(5),
            find(
                "kim@smallshop.example",
                &Stuck(file_for("smallshop.example")),
            ),
        )
        .await
        .expect("the file that was found is used without waiting")
        .unwrap();
        assert_eq!(found.source, "domain");

        // The same inside the other steps: the directory's answer for the
        // domain does not wait for the provider's, nor the first service
        // record for the second.
        struct Half;
        impl Sources for Half {
            async fn fetch(&self, host: &str, path: &str) -> Option<String> {
                match (host, path) {
                    (DIRECTORY_HOST, "/v1.1/smallshop.example") => Some(file_for("listed.example")),
                    (DIRECTORY_HOST, _) => std::future::pending().await,
                    _ => None,
                }
            }
            async fn exchanger(&self, _domain: &str) -> Option<String> {
                Some("mx1.bigmail.example.".to_string())
            }
            async fn service(&self, _name: &str) -> Option<(String, u16)> {
                std::future::pending().await
            }
            async fn text(&self, _name: &str) -> Vec<String> {
                Vec::new()
            }
        }
        let found =
            tokio::time::timeout(Duration::from_secs(5), find("kim@smallshop.example", &Half))
                .await
                .expect("the directory's answer is used without waiting")
                .unwrap();
        assert_eq!(found.source, "directory");
        assert_eq!(found.imap.unwrap().host, "imap.listed.example");
    }

    #[tokio::test]
    async fn the_requests_of_one_step_do_not_wait_for_each_other() {
        // Every place takes a moment to say it has nothing: ten of them.
        // One after another that is ten waits. The settings files, the mail
        // exchanger and the service records go out together (one wait), and
        // the directory after them (a second).
        const WAIT: Duration = Duration::from_millis(200);
        struct Slow;
        impl Sources for Slow {
            async fn fetch(&self, _host: &str, _path: &str) -> Option<String> {
                tokio::time::sleep(WAIT).await;
                None
            }
            async fn exchanger(&self, _domain: &str) -> Option<String> {
                tokio::time::sleep(WAIT).await;
                Some("mx1.mail.bigmail.example.".to_string())
            }
            async fn service(&self, _name: &str) -> Option<(String, u16)> {
                tokio::time::sleep(WAIT).await;
                None
            }
            async fn text(&self, _name: &str) -> Vec<String> {
                Vec::new()
            }
        }
        let started = std::time::Instant::now();
        assert_eq!(find("kim@smallshop.example", &Slow).await, None);
        let took = started.elapsed();
        assert!(took >= WAIT * 2, "{took:?}");
        assert!(took < WAIT * 4, "{took:?}");
    }

    #[tokio::test]
    async fn the_directory_is_asked_about_the_domain_and_never_the_address() {
        let script = Script::default().file(
            "autoconfig.thunderbird.net/v1.1/bigmail.example",
            PROVIDER_FILE,
        );
        let found = find("ana@bigmail.example", &script).await.unwrap();
        assert_eq!(found.source, "directory");
        assert_eq!(found.imap.unwrap().username, "ana@bigmail.example");
        for asked in script.asked() {
            if asked.starts_with("autoconfig.thunderbird.net") {
                assert!(!asked.contains("ana"), "{asked}");
            }
        }
    }

    #[tokio::test]
    async fn a_domain_hosted_by_a_provider_gets_the_providers_settings() {
        let script = Script::default()
            .exchanger("smallshop.example", "mx1.bigmail.example.")
            .file(
                "autoconfig.thunderbird.net/v1.1/bigmail.example",
                PROVIDER_FILE,
            );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "provider");
        let imap = found.imap.unwrap();
        assert_eq!(imap.host, "imap.bigmail.example");
        // The username is the user's own address, not one at the provider.
        assert_eq!(imap.username, "kim@smallshop.example");
    }

    #[tokio::test]
    async fn the_route_comes_from_the_mail_exchanger_alone() {
        let script = Script::default()
            .exchanger("smallshop.example", "MX2.ForwardEmail.net.")
            .exchanger("example.org", "mx.example.org.");
        assert_eq!(
            route("kim@smallshop.example", &script).await,
            Route::ForwardEmail
        );
        assert_eq!(route(" ada@example.org ", &script).await, Route::Other);
        assert_eq!(route("bo@nowhere.example", &script).await, Route::Unknown);
        assert_eq!(route("not an address", &script).await, Route::Unknown);
        // Nothing but the name lookups: no settings file, no directory.
        assert!(script.asked().iter().all(|a| a.starts_with("MX ")));
        // A look-alike is not Forward Email.
        let fake = Script::default().exchanger("x.example", "mx.notforwardemail.net.");
        assert_eq!(route("a@x.example", &fake).await, Route::Other);
        assert_eq!(
            serde_json::to_string(&Route::ForwardEmail).unwrap(),
            "\"forwardemail\""
        );
    }

    #[tokio::test]
    async fn a_domain_on_forward_email_needs_no_directory() {
        let script = Script::default().exchanger("smallshop.example", "mx1.forwardemail.net.");
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "provider");
        assert_eq!(
            found.imap,
            Some(server(
                "imap.forwardemail.net",
                993,
                "tls",
                "kim@smallshop.example"
            ))
        );
        assert_eq!(
            found.smtp,
            Some(server(
                "smtp.forwardemail.net",
                465,
                "tls",
                "kim@smallshop.example"
            ))
        );
        // Nothing about a Forward Email user's domain went to the directory.
        assert!(
            script
                .asked()
                .iter()
                .all(|a| !a.starts_with("autoconfig.thunderbird.net")),
            "{:?}",
            script.asked()
        );
    }

    #[tokio::test]
    async fn a_domain_at_google_workspace_or_microsoft_365_is_known_by_its_exchanger() {
        let cases = [
            (
                "aspmx.l.google.com.",
                "imap.gmail.com",
                "smtp.gmail.com",
                465,
                "tls",
            ),
            (
                "ALT1.ASPMX.L.GOOGLE.COM",
                "imap.gmail.com",
                "smtp.gmail.com",
                465,
                "tls",
            ),
            (
                "aspmx2.googlemail.com.",
                "imap.gmail.com",
                "smtp.gmail.com",
                465,
                "tls",
            ),
            (
                "smallshop-example.mail.protection.outlook.com.",
                "outlook.office365.com",
                "smtp.office365.com",
                587,
                "starttls",
            ),
        ];
        for (exchanger, imap, smtp, smtp_port, smtp_security) in cases {
            let script = Script::default()
                .exchanger("smallshop.example", exchanger)
                .file(
                    "autoconfig.thunderbird.net/v1.1/smallshop.example",
                    &file_for("listed.example"),
                );
            let found = find("kim@smallshop.example", &script).await.unwrap();
            assert_eq!(found.source, "provider", "{exchanger}");
            assert_eq!(
                found.imap,
                Some(server(imap, 993, "tls", "kim@smallshop.example"))
            );
            assert_eq!(
                found.smtp,
                Some(server(
                    smtp,
                    smtp_port,
                    smtp_security,
                    "kim@smallshop.example"
                ))
            );
            assert!(
                script
                    .asked()
                    .iter()
                    .all(|a| !a.starts_with("autoconfig.thunderbird.net")),
                "{exchanger}: {:?}",
                script.asked()
            );
        }
        // A look-alike is not one of them, and goes to the directory.
        for exchanger in [
            "mx.notgoogle.com.",
            "google.com.mx.example.",
            "mx.outlook.com.example.",
        ] {
            let script = Script::default().exchanger("smallshop.example", exchanger);
            assert_eq!(
                find("kim@smallshop.example", &script).await,
                None,
                "{exchanger}"
            );
            assert!(
                script
                    .asked()
                    .contains(&"autoconfig.thunderbird.net/v1.1/smallshop.example".to_string()),
                "{exchanger}"
            );
        }
        // The domain's own file still comes first.
        let script = Script::default()
            .exchanger("smallshop.example", "aspmx.l.google.com.")
            .file(
                "autoconfig.smallshop.example/mail/config-v1.1.xml?emailaddress=kim%40smallshop.example",
                &file_for("smallshop.example"),
            );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "domain");
    }

    /// The outside world on a slow day: every name lookup takes 80 ms, the
    /// directory 400 ms, `autoconfig.<domain>` does not exist (80 ms to find
    /// out) unless the domain publishes its file there (200 ms), and the
    /// domain's web site never answers, so the fetch gives up at its limit.
    struct SlowDay {
        exchanger: &'static str,
        own_file: bool,
        services: bool,
    }

    const DNS: Duration = Duration::from_millis(80);
    const DIRECTORY: Duration = Duration::from_millis(400);

    impl Sources for SlowDay {
        async fn fetch(&self, host: &str, _path: &str) -> Option<String> {
            if host == DIRECTORY_HOST {
                tokio::time::sleep(DIRECTORY).await;
                return None;
            }
            if let Some(domain) = host.strip_prefix("autoconfig.") {
                if self.own_file {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    return Some(file_for(domain));
                }
                tokio::time::sleep(DNS).await;
                return None;
            }
            // The live fetch's own limit.
            tokio::time::sleep(STEP_TIMEOUT).await;
            None
        }
        async fn exchanger(&self, _domain: &str) -> Option<String> {
            tokio::time::sleep(DNS).await;
            Some(self.exchanger.to_string())
        }
        async fn service(&self, name: &str) -> Option<(String, u16)> {
            tokio::time::sleep(DNS).await;
            match name.split('.').next() {
                Some("_imaps") if self.services => Some(("mail.smallhost.example.".into(), 993)),
                Some("_submissions") if self.services => {
                    Some(("mail.smallhost.example.".into(), 465))
                }
                _ => None,
            }
        }
        async fn text(&self, _name: &str) -> Vec<String> {
            tokio::time::sleep(DNS).await;
            Vec::new()
        }
    }

    #[tokio::test]
    async fn a_slow_web_site_or_directory_does_not_hold_up_the_answer() {
        let timed = |email: &'static str, world: SlowDay| async move {
            let started = std::time::Instant::now();
            let found = find(email, &world).await;
            (found, started.elapsed())
        };
        // All five at once, so the test takes as long as the slowest.
        let (gmail, workspace, own, srv, forward) = tokio::join!(
            timed(
                "ada@gmail.com",
                SlowDay {
                    exchanger: "gmail-smtp-in.l.google.com.",
                    own_file: false,
                    services: false
                },
            ),
            timed(
                "kim@workspace.example",
                SlowDay {
                    exchanger: "aspmx.l.google.com.",
                    own_file: false,
                    services: false
                },
            ),
            timed(
                "kim@publishes.example",
                SlowDay {
                    exchanger: "mx.publishes.example.",
                    own_file: true,
                    services: false
                },
            ),
            timed(
                "kim@srvonly.example",
                SlowDay {
                    exchanger: "mx.smallhost.example.",
                    own_file: false,
                    services: true
                },
            ),
            timed(
                "kim@forwarded.example",
                SlowDay {
                    exchanger: "mx1.forwardemail.net.",
                    own_file: false,
                    services: false
                },
            ),
        );
        for (name, (found, took)) in [
            ("gmail.com", &gmail),
            ("Google Workspace", &workspace),
            ("own file", &own),
            ("SRV only", &srv),
            ("Forward Email", &forward),
        ] {
            eprintln!("{name}: {took:?} {:?}", found.as_ref().map(|f| f.source));
        }
        let margin = Duration::from_millis(500);
        // The web site's shorter limit, then the provider at once: no
        // directory, no wait for the service records.
        assert_eq!(
            gmail.0.as_ref().unwrap().imap.as_ref().unwrap().host,
            "imap.gmail.com"
        );
        assert!(gmail.1 < WEB_SITE_TIMEOUT + margin, "{:?}", gmail.1);
        assert_eq!(workspace.0.as_ref().unwrap().source, "provider");
        assert!(workspace.1 < WEB_SITE_TIMEOUT + margin, "{:?}", workspace.1);
        assert_eq!(
            forward.0.as_ref().unwrap().imap.as_ref().unwrap().host,
            "imap.forwardemail.net"
        );
        assert!(forward.1 < WEB_SITE_TIMEOUT + margin, "{:?}", forward.1);
        // The domain's own file as soon as it comes.
        assert_eq!(own.0.as_ref().unwrap().source, "domain");
        assert!(own.1 < Duration::from_millis(200) + margin, "{:?}", own.1);
        // The service records came in long before the directory said no.
        assert_eq!(srv.0.as_ref().unwrap().source, "dns");
        assert!(srv.1 < WEB_SITE_TIMEOUT + DIRECTORY + margin, "{:?}", srv.1);
    }

    #[tokio::test]
    async fn service_records_are_the_last_resort_and_prefer_tls_from_the_start() {
        let script = Script::default()
            .service(
                "_imaps._tcp.smallshop.example.",
                "mail.smallshop.example.",
                993,
            )
            .service(
                "_imap._tcp.smallshop.example.",
                "mail.smallshop.example.",
                143,
            )
            .service("_submissions._tcp.smallshop.example.", ".", 0)
            .service(
                "_submission._tcp.smallshop.example.",
                "mail.smallshop.example.",
                587,
            );
        let found = find("kim@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "dns");
        assert_eq!(
            found.imap,
            Some(server(
                "mail.smallshop.example",
                993,
                "tls",
                "kim@smallshop.example"
            ))
        );
        // "." with port 0 says the service is not offered there.
        assert_eq!(
            found.smtp,
            Some(server(
                "mail.smallshop.example",
                587,
                "starttls",
                "kim@smallshop.example"
            ))
        );
    }

    #[tokio::test]
    async fn a_domain_on_forward_email_gets_its_separate_calendar_and_contacts_hosts() {
        let script = Script::default().exchanger("smallshop.example", "mx2.forwardemail.net.");
        let found = find_dav("ada@smallshop.example", &script).await.unwrap();
        assert_eq!(found.source, "provider");
        assert_eq!(
            found.caldav.as_deref(),
            Some("https://caldav.forwardemail.net")
        );
        assert_eq!(
            found.carddav.as_deref(),
            Some("https://carddav.forwardemail.net")
        );
        assert!(
            script
                .asked()
                .iter()
                .all(|a| a.starts_with("MX ") || a.starts_with("SRV ")),
            "only DNS is asked: {:?}",
            script.asked()
        );
    }

    #[tokio::test]
    async fn calendar_and_contacts_service_records_are_read_apart() {
        let script = Script::default()
            .exchanger("example.org", "mx.example.org.")
            .service("_caldavs._tcp.example.org.", "cal.example.org.", 443)
            .service("_carddavs._tcp.example.org.", "dav.other.example.", 8443);
        let found = find_dav("ada@example.org", &script).await.unwrap();
        assert_eq!(found.source, "dns");
        assert_eq!(found.caldav.as_deref(), Some("https://cal.example.org"));
        assert_eq!(
            found.carddav.as_deref(),
            Some("https://dav.other.example:8443")
        );
        assert!(
            script
                .asked()
                .iter()
                .all(|a| a.starts_with("MX ") || a.starts_with("SRV ")),
            "only DNS is asked: {:?}",
            script.asked()
        );
    }

    #[tokio::test]
    async fn a_text_record_beside_the_service_record_says_where_on_the_host() {
        let script = Script::default()
            .service("_caldavs._tcp.example.org.", "cloud.example.org.", 443)
            .text("_caldavs._tcp.example.org.", "path=/remote.php/dav/")
            .service("_carddavs._tcp.example.org.", "cloud.example.org.", 8443)
            .text("_carddavs._tcp.example.org.", "v=other")
            .text("_carddavs._tcp.example.org.", " path=/dav/contacts ");
        let found = find_dav("ada@example.org", &script).await.unwrap();
        assert_eq!(
            found.caldav.as_deref(),
            Some("https://cloud.example.org/remote.php/dav/")
        );
        assert_eq!(
            found.carddav.as_deref(),
            Some("https://cloud.example.org:8443/dav/contacts")
        );
        // A path with no service record names no server.
        let alone = Script::default().text("_caldavs._tcp.example.org.", "path=/dav/");
        assert_eq!(find_dav("ada@example.org", &alone).await, None);
    }

    #[test]
    fn only_a_plain_path_is_taken_from_a_text_record() {
        assert_eq!(dav_path("path=/dav/").as_deref(), Some("/dav/"));
        assert_eq!(
            dav_path("path=/SOGo/dav/ada%40example.org/").as_deref(),
            Some("/SOGo/dav/ada%40example.org/")
        );
        for bad in [
            "path=",
            "path=/",
            "path=dav/",
            "path=//evil.example/dav/",
            "path=/dav/../admin/",
            "path=/dav/?x=1",
            "path=/dav/#top",
            "path=/dav/@evil.example:443/x y",
            "path=/dav\r\nHost: evil.example",
            "path=https://evil.example/dav/",
            "other=/dav/",
            "",
        ] {
            assert_eq!(dav_path(bad), None, "{bad:?}");
        }
    }

    #[tokio::test]
    async fn a_service_record_saying_not_offered_gives_nothing_for_that_service() {
        let script = Script::default()
            .service("_caldavs._tcp.example.org.", ".", 0)
            .service("_carddavs._tcp.example.org.", "dav.example.org.", 443);
        let found = find_dav("ada@example.org", &script).await.unwrap();
        assert_eq!(found.caldav, None);
        assert_eq!(found.carddav.as_deref(), Some("https://dav.example.org"));
        let none = Script::default();
        assert_eq!(find_dav("ada@example.org", &none).await, None);
        assert_eq!(find_dav("not an address", &none).await, None);
    }

    #[tokio::test]
    async fn nothing_found_is_not_an_error() {
        assert_eq!(
            find("kim@smallshop.example", &Script::default()).await,
            None
        );
        assert_eq!(find("not an address", &Script::default()).await, None);
    }

    #[tokio::test]
    async fn a_fetch_asks_for_the_file_and_ignores_a_redirect() {
        use tokio::io::duplex;

        let (client, mut server) = duplex(4096);
        let serve = tokio::spawn(async move {
            let mut seen = vec![0u8; 1024];
            let n = server.read(&mut seen).await.unwrap();
            server
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\n\r\n<clientConfig/>")
                .await
                .unwrap();
            String::from_utf8_lossy(&seen[..n]).into_owned()
        });
        let body = get(client, "autoconfig.example.com", "/mail/config-v1.1.xml")
            .await
            .unwrap();
        assert_eq!(body.as_deref(), Some("<clientConfig/>"));
        let request = serve.await.unwrap();
        assert!(request.starts_with("GET /mail/config-v1.1.xml HTTP/1.1\r\n"));
        assert!(request.contains("\r\nHost: autoconfig.example.com\r\n"));

        let (client, mut server) = duplex(4096);
        tokio::spawn(async move {
            let mut seen = vec![0u8; 1024];
            let _ = server.read(&mut seen).await;
            let _ = server
                .write_all(b"HTTP/1.1 302 Found\r\nLocation: https://elsewhere.example/\r\n\r\n")
                .await;
        });
        let body = get(client, "autoconfig.example.com", "/mail/config-v1.1.xml")
            .await
            .unwrap();
        assert_eq!(body, None);
    }

    // Needs the internet, so it is skipped unless asked for:
    // cargo test --lib mail::autoconfig -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn finds_real_providers_over_the_network() {
        let live = Live::new();
        let gmail = find("someone@gmail.com", &live).await.unwrap();
        assert_eq!(gmail.source, "directory");
        assert_eq!(gmail.imap.unwrap().host, "imap.gmail.com");

        let exchanger = live.exchanger("forwardemail.net").await.unwrap();
        assert!(
            exchanger
                .trim_end_matches('.')
                .ends_with("forwardemail.net"),
            "{exchanger}"
        );
        let hosted = find("someone@forwardemail.net", &live).await.unwrap();
        assert_eq!(hosted.imap.unwrap().host, "imap.forwardemail.net");
    }
}
