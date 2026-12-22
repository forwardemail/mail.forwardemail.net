//! Connecting to a mail server.
//!
//! Every connection is TLS before a credential is sent. A certificate the
//! operating system does not trust is an error, unless the user chose to
//! trust that exact certificate (by its SHA-256 fingerprint) for that
//! server. Addresses on this machine or the local network are refused unless the
//! user allowed that server in a native dialog (local_hosts.rs), so a hostile
//! page that reached these commands could not use them to probe the local
//! network.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{ready, Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_rustls::rustls::client::danger::{
    HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier,
};
use tokio_rustls::rustls::crypto::CryptoProvider;
use tokio_rustls::rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use tokio_rustls::rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme,
};
use tokio_rustls::TlsConnector;

use super::error::MailError;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

fn is_local_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        // "this network", 0.0.0.0/8: connecting to 0.x reaches this machine
        || o[0] == 0
        // carrier-grade NAT, 100.64.0.0/10
        || (o[0] == 100 && (o[1] & 0xc0) == 64)
        // protocol assignments, 192.0.0.0/24 (RFC 6890): never a mail server
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        // benchmarking, 198.18.0.0/15 (RFC 2544): routed inside a network,
        // and what some VPNs and proxies hand out for names they answer
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
        // reserved, 240.0.0.0/4
        || o[0] >= 240
}

fn is_local_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_local_v4(v4);
    }
    let s = ip.segments();
    // Addresses that carry an IPv4 address inside them reach that address:
    // NAT64 (64:ff9b::/96, RFC 6052) and 6to4 (2002::/16, RFC 3056).
    if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|x| *x == 0) {
        return is_local_v4(Ipv4Addr::new(
            (s[6] >> 8) as u8,
            s[6] as u8,
            (s[7] >> 8) as u8,
            s[7] as u8,
        ));
    }
    if s[0] == 0x2002 {
        return is_local_v4(Ipv4Addr::new(
            (s[1] >> 8) as u8,
            s[1] as u8,
            (s[2] >> 8) as u8,
            s[2] as u8,
        ));
    }
    // The old "IPv4-compatible" form, ::a.b.c.d (RFC 4291 2.5.5.1). Some
    // systems still deliver it to that IPv4 address. :: and ::1 are below.
    if s[..6].iter().all(|x| *x == 0) && (s[6] != 0 || s[7] > 1) {
        return is_local_v4(Ipv4Addr::new(
            (s[6] >> 8) as u8,
            s[6] as u8,
            (s[7] >> 8) as u8,
            s[7] as u8,
        ));
    }
    let first = s[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // unique local, fc00::/7
        || (first & 0xfe00) == 0xfc00
        // link local, fe80::/10
        || (first & 0xffc0) == 0xfe80
        // site local (deprecated, still routed on some networks), fec0::/10
        || (first & 0xffc0) == 0xfec0
        // NAT64 inside one network, 64:ff9b:1::/48 (RFC 8215): where it
        // leads is that network's choice
        || (first == 0x64 && s[1] == 0xff9b && s[2] == 1)
}

pub fn is_local_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_local_v4(v4),
        IpAddr::V6(v6) => is_local_v6(v6),
    }
}

/// A host name as a user types it: letters, digits, dots and hyphens, or an
/// IP address. Anything else (a URL, a path, spaces) is refused.
pub fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    })
}

/// Resolve the host to the addresses to connect to. Connections are made to
/// these exact addresses, so a second DNS answer cannot swap in a local one
/// after the check. Every address is checked, not just the first. A local
/// address is allowed only for a host and port the user allowed
/// (local_hosts.rs), or
/// with `allow_local`, which only the engine's own tests set.
pub(super) async fn resolve(
    host: &str,
    port: u16,
    allow_local: bool,
) -> Result<Vec<SocketAddr>, MailError> {
    if !valid_host(host) {
        return Err(MailError::input("That is not a valid server name"));
    }
    if port == 0 {
        return Err(MailError::input("That is not a valid port"));
    }
    let mut addrs: Vec<SocketAddr> = Vec::new();
    for addr in tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| MailError::timeout("looking up the server"))?
        .map_err(|e| MailError::new("dns", format!("Could not find the server: {e}")))?
    {
        if !addrs.contains(&addr) {
            addrs.push(addr);
        }
    }
    if addrs.is_empty() {
        return Err(MailError::new("dns", "Could not find the server"));
    }
    if !allow_local
        && addrs.iter().any(|a| is_local_address(a.ip()))
        && !super::local_hosts::is_approved(host, port)
    {
        super::local_hosts::note_refused(host, port);
        return Err(MailError::local(host, port));
    }
    Ok(addrs)
}

/// How long a connection may be quiet before the system checks that the
/// other end is still there, and how often it checks after that. A mail
/// connection is quiet most of the time (IDLE waits for minutes), and one
/// that died while the computer slept or changed networks is otherwise only
/// noticed when a command times out.
const KEEPALIVE_AFTER: Duration = Duration::from_secs(60);
const KEEPALIVE_EVERY: Duration = Duration::from_secs(15);

fn keep_alive(stream: &TcpStream) {
    let settings = socket2::TcpKeepalive::new()
        .with_time(KEEPALIVE_AFTER)
        .with_interval(KEEPALIVE_EVERY);
    // Best effort: a connection without keepalive still works.
    let _ = socket2::SockRef::from(stream).set_tcp_keepalive(&settings);
}

/// Try each address in the order DNS gave them until one answers. A host
/// name often has an IPv6 and an IPv4 address and the server may listen on
/// only one of them (localhost is ::1 first on macOS, for one). All the
/// attempts share one deadline: each gets an equal share of the time that is
/// left, so an address that never answers cannot use up the time for the
/// ones after it, and the last one gets whatever remains.
pub(super) async fn connect_any(
    addrs: &[SocketAddr],
    within: Duration,
) -> Result<TcpStream, MailError> {
    let deadline = tokio::time::Instant::now() + within;
    let mut last = MailError::new("network", "Could not find the server");
    for (i, addr) in addrs.iter().enumerate() {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return Err(MailError::timeout("connecting to the server"));
        }
        let share = left / (addrs.len() - i) as u32;
        last = match tokio::time::timeout(share, TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                keep_alive(&stream);
                return Ok(stream);
            }
            // Nothing listens on that port: a wrong port, or the server is
            // down. Told apart from other failures so the app can say so.
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                MailError::new("refused", format!("Could not connect: {e}"))
            }
            Ok(Err(e)) => MailError::new("network", format!("Could not connect: {e}")),
            Err(_) => MailError::timeout("connecting to the server"),
        };
    }
    Err(last)
}

pub async fn connect_plain(
    host: &str,
    port: u16,
    allow_local: bool,
) -> Result<TcpStream, MailError> {
    let addrs = resolve(host, port, allow_local).await?;
    let stream = connect_any(&addrs, CONNECT_TIMEOUT).await?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// Builds for the WebDriver tests (the `webdriver` feature, which a release
/// never has) trust only the certificate authority in the file FE_E2E_TRUST_CA
/// names, when it is set. The tests' local mail and calendar servers use a
/// certificate from it (e2e-webview/fixtures/tls). Every other build, and a
/// test build without the variable, uses the operating system's store.
#[cfg(feature = "webdriver")]
fn e2e_roots() -> Option<Result<tokio_rustls::rustls::RootCertStore, String>> {
    use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer};
    let path = std::env::var_os("FE_E2E_TRUST_CA")?;
    Some((|| {
        let mut roots = tokio_rustls::rustls::RootCertStore::empty();
        for cert in CertificateDer::pem_file_iter(&path).map_err(|e| e.to_string())? {
            roots
                .add(cert.map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        }
        Ok(roots)
    })())
}

fn crypto_provider() -> Arc<CryptoProvider> {
    static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    PROVIDER
        .get_or_init(|| Arc::new(tokio_rustls::rustls::crypto::ring::default_provider()))
        .clone()
}

/// The operating system's certificate check (or, in a WebDriver test build,
/// the test authority's).
fn system_verifier() -> Result<Arc<dyn ServerCertVerifier>, MailError> {
    static VERIFIER: OnceLock<Result<Arc<dyn ServerCertVerifier>, String>> = OnceLock::new();
    VERIFIER
        .get_or_init(|| {
            #[cfg(feature = "webdriver")]
            if let Some(roots) = e2e_roots() {
                return tokio_rustls::rustls::client::WebPkiServerVerifier::builder_with_provider(
                    Arc::new(roots?),
                    crypto_provider(),
                )
                .build()
                .map(|v| v as Arc<dyn ServerCertVerifier>)
                .map_err(|e| e.to_string());
            }
            // Android: the system's check lives in Java and has to be
            // reached through a class added to the app's Android project.
            // Mozilla's list of authorities, built in, needs nothing from
            // the project. It does not include an authority the user added
            // to the phone; such a server is trusted by its fingerprint, as
            // a self-signed one is.
            #[cfg(target_os = "android")]
            {
                let roots = tokio_rustls::rustls::RootCertStore::from_iter(
                    webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
                );
                tokio_rustls::rustls::client::WebPkiServerVerifier::builder_with_provider(
                    Arc::new(roots),
                    crypto_provider(),
                )
                .build()
                .map(|v| v as Arc<dyn ServerCertVerifier>)
                .map_err(|e| e.to_string())
            }
            #[cfg(not(target_os = "android"))]
            rustls_platform_verifier::Verifier::new(crypto_provider())
                .map(|v| Arc::new(v) as Arc<dyn ServerCertVerifier>)
                .map_err(|e| e.to_string())
        })
        .clone()
        .map_err(|e| MailError::new("tls", e))
}

/// A certificate's SHA-256, as colon-separated upper-case hex: the form
/// browsers and `openssl x509 -fingerprint -sha256` show.
pub fn fingerprint(cert: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, cert)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// Compared without regard to case, colons or spaces, so a fingerprint
/// pasted from elsewhere matches.
fn same_fingerprint(a: &str, b: &str) -> bool {
    let plain = |s: &str| -> String {
        s.chars()
            .filter(char::is_ascii_hexdigit)
            .map(|c| c.to_ascii_uppercase())
            .collect()
    };
    let a = plain(a);
    a.len() == 64 && a == plain(b)
}

/// The system's check, and for a server the user trusted by fingerprint,
/// that exact certificate as well. Either is enough. The certificate seen is
/// noted, so a refusal can show its fingerprint.
///
/// The handshake's signatures are always checked: a server only gets past
/// this with the private key of the certificate it shows.
#[derive(Debug)]
struct Checked {
    system: Arc<dyn ServerCertVerifier>,
    trusted: Option<String>,
    seen: Arc<std::sync::Mutex<Seen>>,
}

/// The certificate a server showed, and what the system made of it.
#[derive(Debug, Default, Clone)]
pub struct Seen {
    /// The server's own certificate, DER.
    pub der: Option<Vec<u8>>,
    pub system_trusted: Option<bool>,
}

impl ServerCertVerifier for Checked {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let print = fingerprint(end_entity.as_ref());
        let verdict = self.system.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        *self.seen.lock().unwrap_or_else(|e| e.into_inner()) = Seen {
            der: Some(end_entity.as_ref().to_vec()),
            system_trusted: Some(verdict.is_ok()),
        };
        match verdict {
            Ok(verified) => Ok(verified),
            Err(_)
                if self
                    .trusted
                    .as_deref()
                    .is_some_and(|t| same_fingerprint(t, &print)) =>
            {
                Ok(ServerCertVerified::assertion())
            }
            Err(e) => Err(e),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.system.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.system.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.system.supported_verify_schemes()
    }
}

fn tls_config(
    trusted: Option<&str>,
    seen: Arc<std::sync::Mutex<Seen>>,
) -> Result<Arc<ClientConfig>, MailError> {
    let verifier = Checked {
        system: system_verifier()?,
        trusted: trusted.map(str::to_string),
        seen,
    };
    let config = ClientConfig::builder_with_provider(crypto_provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| MailError::new("tls", e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    Ok(Arc::new(config))
}

/// What to say about a certificate the check refused.
fn certificate_error(
    error: &CertificateError,
    seen: Option<String>,
    trusted: Option<&str>,
) -> MailError {
    let changed = trusted.is_some();
    let mut out = if changed {
        MailError::new(
            "cert_changed",
            "The server's certificate is not the one you trusted. If its owner did not change it, someone may be intercepting the connection.",
        )
    } else {
        let why = match error {
            CertificateError::UnknownIssuer | CertificateError::BadSignature => {
                "is not from an authority this computer trusts. Self-signed certificates look like this"
            }
            CertificateError::Expired | CertificateError::ExpiredContext { .. } => "has expired",
            CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => {
                "is not valid yet. Check the date on this computer"
            }
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => {
                "was made for a different server name"
            }
            CertificateError::Revoked => "has been revoked",
            _ => "was not accepted",
        };
        MailError::new("cert", format!("The server's certificate {why}."))
    };
    out.fingerprint = seen;
    out
}

/// Secure a connection. `trusted` is the fingerprint of a certificate the
/// user chose to trust for this host; it is passed only for the host and
/// port it was trusted for.
pub async fn upgrade(
    host: &str,
    stream: TcpStream,
    trusted: Option<&str>,
) -> Result<TlsStream<TcpStream>, MailError> {
    upgrade_seen(host, stream, trusted).await.0
}

/// `upgrade`, and the certificate the server showed whether or not it was
/// accepted (for the connection check in diagnose.rs).
pub async fn upgrade_seen(
    host: &str,
    stream: TcpStream,
    trusted: Option<&str>,
) -> (Result<TlsStream<TcpStream>, MailError>, Seen) {
    let seen = Arc::new(std::sync::Mutex::new(Seen::default()));
    let result = secure(host, stream, trusted, seen.clone()).await;
    let seen = seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
    (result, seen)
}

async fn secure(
    host: &str,
    stream: TcpStream,
    trusted: Option<&str>,
    seen: Arc<std::sync::Mutex<Seen>>,
) -> Result<TlsStream<TcpStream>, MailError> {
    let name = ServerName::try_from(host.to_string())
        .map_err(|_| MailError::input("That is not a valid server name"))?;
    let connector = TlsConnector::from(tls_config(trusted, seen.clone())?);
    let result = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(name, stream))
        .await
        .map_err(|_| MailError::timeout("securing the connection"))?;
    result.map_err(|e| {
        let refused = e
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<TlsError>())
            .and_then(|tls| match tls {
                TlsError::InvalidCertificate(reason) => Some(reason.clone()),
                _ => None,
            });
        match refused {
            Some(reason) => certificate_error(
                &reason,
                seen.lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .der
                    .as_deref()
                    .map(fingerprint),
                trusted,
            ),
            None => MailError::new("tls", format!("The connection could not be secured: {e}")),
        }
    })
}

pub async fn connect_tls(
    host: &str,
    port: u16,
    allow_local: bool,
    trusted: Option<&str>,
) -> Result<TlsStream<TcpStream>, MailError> {
    let stream = connect_plain(host, port, allow_local).await?;
    upgrade(host, stream, trusted).await
}

/// How many lists inside each other an IMAP answer may hold.
///
/// The IMAP library's parser calls itself for each one, and a message's
/// BODYSTRUCTURE has one or more for every part inside a part. The sender
/// chooses how many those are, and enough of them use up the thread's stack,
/// which ends the whole app. Ordinary mail stays far below this, and it is
/// well within what the parser can take on a 2 MB stack in a debug build.
const MAX_NESTING: usize = 32;

/// Counts the lists open in an IMAP answer, across however many reads it
/// arrives in. Parentheses in a quoted string or a literal are text.
#[derive(Debug, Default)]
struct Nesting {
    depth: usize,
    quoted: bool,
    escaped: bool,
    /// The number in the braces just read, a literal's size if the line ends there.
    announced: Option<usize>,
    /// Bytes of a literal still to come.
    literal: usize,
}

impl Nesting {
    /// Take in the next bytes. True when they go deeper than MAX_NESTING.
    fn too_deep(&mut self, mut bytes: &[u8]) -> bool {
        while let Some((&byte, rest)) = bytes.split_first() {
            if self.literal > 0 {
                let skipped = self.literal.min(bytes.len());
                self.literal -= skipped;
                bytes = &bytes[skipped..];
                continue;
            }
            bytes = rest;
            if byte == b'\n' {
                self.quoted = false;
                self.escaped = false;
                match self.announced.take() {
                    Some(size) => self.literal = size,
                    // The end of the answer, not of a line inside it.
                    None => self.depth = 0,
                }
                continue;
            }
            if self.quoted {
                match byte {
                    _ if self.escaped => self.escaped = false,
                    b'\\' => self.escaped = true,
                    b'"' => self.quoted = false,
                    _ => {}
                }
                continue;
            }
            self.announced = match (byte, self.announced) {
                (b'{', _) => Some(0),
                (b'0'..=b'9', Some(size)) => Some(
                    size.saturating_mul(10)
                        .saturating_add(usize::from(byte - b'0')),
                ),
                (b'}' | b'\r', size) => size,
                _ => None,
            };
            match byte {
                b'"' => self.quoted = true,
                b'(' => self.depth += 1,
                b')' => self.depth = self.depth.saturating_sub(1),
                _ => {}
            }
            if self.depth > MAX_NESTING {
                return true;
            }
        }
        false
    }
}

/// A connection to an IMAP server that fails, before the parser sees it, on
/// an answer nested deeper than MAX_NESTING.
#[derive(Debug)]
pub struct Shallow<T> {
    inner: T,
    nesting: Nesting,
    too_deep: bool,
}

impl<T> Shallow<T> {
    pub fn new(inner: T) -> Self {
        Shallow {
            inner,
            nesting: Nesting::default(),
            too_deep: false,
        }
    }

    pub fn into_inner(self) -> T {
        self.inner
    }

    /// Whether that is why the connection failed.
    pub fn too_deep(&self) -> bool {
        self.too_deep
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Shallow<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        let before = buf.filled().len();
        ready!(Pin::new(&mut this.inner).poll_read(cx, buf))?;
        this.too_deep |= this.nesting.too_deep(&buf.filled()[before..]);
        Poll::Ready(if this.too_deep {
            Err(io::Error::other("The server's answer is nested too deeply"))
        } else {
            Ok(())
        })
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Shallow<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A FETCH answer about a message with `depth` multiparts inside each other.
    fn structure(depth: usize) -> Vec<u8> {
        format!(
            "* 1 FETCH (UID 7 BODYSTRUCTURE {}(\"TEXT\" \"PLAIN\" NIL NIL NIL \"7BIT\" 1 1){})\r\n",
            "(".repeat(depth),
            " \"MIXED\")".repeat(depth)
        )
        .into_bytes()
    }

    #[test]
    fn a_message_nested_too_deeply_is_an_error_and_not_a_crash() {
        use tokio::io::AsyncWriteExt;
        let read = |depth: usize| {
            crate::mail::rt::block_on(async move {
                let line = structure(depth);
                let (client, mut server) = tokio::io::duplex(line.len());
                server.write_all(&line).await.unwrap();
                let mut client = async_imap::Client::new(Shallow::new(client));
                let answer = client.read_response().await;
                (
                    answer.is_ok_and(|a| a.is_some()),
                    client.get_ref().too_deep(),
                )
            })
        };
        assert_eq!(read(3), (true, false));
        // As deep as is let through: the parser has to manage it.
        assert_eq!(read(MAX_NESTING - 2), (true, false));
        assert_eq!(read(MAX_NESTING - 1), (false, true));
        assert_eq!(read(5_000), (false, true));
    }

    #[test]
    fn counts_only_the_lists_of_one_answer() {
        let deep = "(".repeat(MAX_NESTING + 1);
        let check = |answer: &str| {
            let whole = Nesting::default().too_deep(answer.as_bytes());
            // However it is cut up on the way.
            let mut nesting = Nesting::default();
            let bytewise = answer.bytes().any(|b| nesting.too_deep(&[b]));
            assert_eq!(whole, bytewise, "{answer}");
            whole
        };
        assert!(check(&deep));
        // Text: in quotes, after an escaped quote, and in a literal.
        assert!(!check(&format!("* 1 FETCH (X \"{deep}\")\r\n")));
        assert!(!check(&format!("* 1 FETCH (X \"\\\"{deep}\")\r\n")));
        assert!(!check(&format!(
            "* 1 FETCH (X {{{}}}\r\n{deep})\r\n",
            deep.len()
        )));
        // After any of them the count goes on.
        assert!(check(&format!("* 1 FETCH (X \"(\" {deep}")));
        assert!(check(&format!("* 1 FETCH (X {{3}}\r\n((( {deep}")));
        let half = "(".repeat(MAX_NESTING / 2 + 1);
        assert!(check(&format!("* 1 FETCH {half}{{0}}\r\n{half}")));
        // Each answer starts again, whatever text the last one had in it.
        assert!(!check(&format!("* OK \"{half}\r\n* OK {half}\r\n")));
    }

    #[test]
    fn a_fingerprint_matches_however_it_was_written() {
        let print = fingerprint(b"a certificate");
        assert_eq!(print.len(), 32 * 3 - 1);
        assert!(print
            .chars()
            .all(|c| c == ':' || c.is_ascii_hexdigit() && !c.is_ascii_lowercase()));
        assert!(same_fingerprint(&print, &print));
        assert!(same_fingerprint(
            &print.to_lowercase().replace(':', " "),
            &print
        ));
        assert!(!same_fingerprint(&fingerprint(b"another"), &print));
        // Something too short to be a SHA-256 never matches, not even itself.
        assert!(!same_fingerprint("AB:CD", "AB:CD"));
        assert!(!same_fingerprint("", ""));
    }

    #[test]
    fn says_what_is_wrong_with_a_certificate_and_names_it() {
        let print = Some("AB".to_string());
        let unknown = certificate_error(&CertificateError::UnknownIssuer, print.clone(), None);
        assert_eq!(unknown.kind, "cert");
        assert!(unknown.message.contains("Self-signed"));
        assert_eq!(unknown.fingerprint, print);
        let expired = certificate_error(&CertificateError::Expired, None, None);
        assert!(expired.message.contains("expired"));
        // A certificate other than the one trusted is a warning, whatever
        // the system says about it.
        let changed = certificate_error(&CertificateError::UnknownIssuer, None, Some("CD"));
        assert_eq!(changed.kind, "cert_changed");
    }

    #[test]
    fn refuses_addresses_on_this_machine_and_the_local_network() {
        for local in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.9",
            "192.168.1.20",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fe80::1",
            "fd12:3456::1",
            "::ffff:192.168.1.20",
            "0.1.2.3",
            "224.0.0.251",
            "255.255.255.255",
            "240.0.0.1",
            "64:ff9b::a00:1",
            "64:ff9b::c0a8:114",
            "2002:c0a8:0114::1",
            "2002:7f00:1::",
            "fec0::1",
            "ff02::fb",
            "192.0.0.8",
            "198.18.0.1",
            "198.19.255.254",
            "::127.0.0.1",
            "::10.0.0.5",
            "64:ff9b:1::a00:1",
        ] {
            assert!(is_local_address(local.parse().unwrap()), "{local}");
        }
    }

    #[test]
    fn allows_public_addresses() {
        for public in [
            "8.8.8.8",
            "172.32.0.1",
            "100.128.0.1",
            "2606:4700::1111",
            // NAT64 and 6to4 of a public address are public.
            "64:ff9b::808:808",
            "2002:808:808::1",
            "::8.8.8.8",
            "198.17.0.1",
            "198.20.0.1",
            "192.0.1.1",
        ] {
            assert!(!is_local_address(public.parse().unwrap()), "{public}");
        }
    }

    #[test]
    fn accepts_host_names_and_refuses_anything_else() {
        assert!(valid_host("imap.example.com"));
        assert!(valid_host("mail-1.example.co.uk"));
        assert!(valid_host("192.0.2.10"));
        for bad in [
            "",
            "imap.example.com/inbox",
            "https://imap.example.com",
            "imap example.com",
            "imap.example.com:993",
            "-imap.example.com",
            "imap..example.com",
            "user@imap.example.com",
        ] {
            assert!(!valid_host(bad), "{bad}");
        }
    }

    /// A port on this machine that nothing listens on.
    async fn closed_port() -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap()
    }

    #[test]
    fn connects_to_the_next_address_when_the_first_refuses() {
        crate::mail::rt::block_on(async {
            let refused = closed_port().await;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let open = listener.local_addr().unwrap();
            let stream = connect_any(&[refused, open], Duration::from_secs(5))
                .await
                .expect("the second address should have answered");
            assert_eq!(stream.peer_addr().unwrap(), open);
        });
    }

    #[test]
    fn reports_the_last_failure_when_no_address_answers() {
        crate::mail::rt::block_on(async {
            let first = closed_port().await;
            let second = closed_port().await;
            let error = connect_any(&[first, second], Duration::from_secs(5))
                .await
                .expect_err("nothing listens on either port");
            assert_eq!(error.kind, "refused");
            assert!(
                error.message.starts_with("Could not connect"),
                "{}",
                error.message
            );
        });
    }

    #[test]
    fn localhost_reaches_a_server_listening_on_ipv4_only() {
        crate::mail::rt::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            connect_plain("localhost", port, true)
                .await
                .expect("localhost should reach 127.0.0.1 even when ::1 comes first");
        });
    }

    #[test]
    fn refuses_localhost_unless_the_user_allowed_it() {
        crate::mail::rt::block_on(async {
            let error = connect_plain("localhost", 993, false).await.unwrap_err();
            assert_eq!(error.kind, "local");
            // Named, so the app can ask about this server and port
            assert_eq!(error.host.as_deref(), Some("localhost"));
            assert_eq!(error.port, Some(993));
        });
    }

    #[test]
    fn reaches_a_local_server_the_user_allowed() {
        crate::mail::rt::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            // (an address no other test allows, since the list is shared)
            super::super::local_hosts::approve_for_tests("127.0.0.1", port);
            connect_plain("127.0.0.1", port, false)
                .await
                .expect("an allowed local server should be reached");
            // Another service on the same machine stays out of reach.
            let other = if port == u16::MAX { port - 1 } else { port + 1 };
            let error = connect_plain("127.0.0.1", other, false).await.unwrap_err();
            assert_eq!(error.kind, "local");
        });
    }
}
