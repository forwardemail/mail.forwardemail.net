//! A connection check for one mail server, for Settings and for support.
//!
//! It goes as far as sign-in and stops: the server name is looked up, a
//! connection made, TLS set up (with what the certificate says, trusted or
//! not), and the server asked what it offers, timing each step. No username
//! or password is sent, so a check cannot count as a failed sign-in or lock
//! an account. The first step that fails ends the check and says why.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use super::error::MailError;
use super::imap::Security;
use super::net;

const STEP_TIMEOUT: Duration = Duration::from_secs(20);
/// Lines read from a server for one answer. A capability list is a few.
const MAX_LINES: usize = 64;
const MAX_LINE: usize = 8 * 1024;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Imap,
    Smtp,
}

/// What to check. No credentials: the check stops before sign-in.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub protocol: Protocol,
    pub host: String,
    pub port: u16,
    pub security: Security,
    /// Set only by the engine's own tests. The page cannot set it: a server
    /// on the local network is allowed through local_hosts.rs instead.
    #[serde(skip_deserializing)]
    pub allow_local: bool,
    #[serde(default)]
    pub trusted_cert: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    /// dns, connect, starttls, tls, greeting, capabilities
    pub name: &'static str,
    pub ok: bool,
    pub ms: u64,
    pub detail: String,
    /// The error kind when it failed, for the app's own wording.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Certificate {
    pub subject: Option<String>,
    pub issuer: Option<String>,
    /// As the certificate writes it, turned into YYYY-MM-DD HH:MM:SS UTC.
    pub not_after: Option<String>,
    pub fingerprint: String,
    pub trusted_by_system: bool,
    pub trusted_by_you: bool,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub steps: Vec<Step>,
    pub certificate: Option<Certificate>,
    /// e.g. TLSv1_3
    pub tls_version: Option<String>,
    pub cipher: Option<String>,
    /// What the server says it can do (CAPABILITY or EHLO), sign-in methods
    /// left out.
    pub offers: Vec<String>,
    /// How it accepts a sign-in: PLAIN, LOGIN, XOAUTH2 and so on.
    pub sign_in: Vec<String>,
}

impl Report {
    fn passed(&mut self, name: &'static str, started: Instant, detail: impl Into<String>) {
        self.steps.push(Step {
            name,
            ok: true,
            ms: started.elapsed().as_millis() as u64,
            detail: detail.into(),
            kind: None,
        });
    }

    fn failed(&mut self, name: &'static str, started: Instant, err: &MailError) {
        self.steps.push(Step {
            name,
            ok: false,
            ms: started.elapsed().as_millis() as u64,
            detail: err.message.clone(),
            kind: Some(err.kind),
        });
    }
}

/// Run the check. Always answers with a report; a failure is its last step.
pub async fn check(target: &Target) -> Report {
    let mut report = Report::default();
    let host = target.host.trim();
    let started = Instant::now();
    let addrs = match net::resolve(host, target.port, target.allow_local).await {
        Ok(addrs) => addrs,
        Err(err) => {
            report.failed("dns", started, &err);
            return report;
        }
    };
    let listed: Vec<String> = addrs.iter().map(|a| a.ip().to_string()).collect();
    report.passed("dns", started, listed.join(", "));

    let started = Instant::now();
    let stream = match net::connect_any(&addrs, net::CONNECT_TIMEOUT).await {
        Ok(stream) => stream,
        Err(err) => {
            report.failed("connect", started, &err);
            return report;
        }
    };
    let peer = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or_default();
    report.passed("connect", started, peer);

    let stream = if target.security == Security::Starttls {
        let started = Instant::now();
        let mut plain = BufReader::new(stream);
        match starttls(&mut plain, target.protocol).await {
            Ok(()) => report.passed("starttls", started, "The server agreed to STARTTLS"),
            Err(err) => {
                report.failed("starttls", started, &err);
                return report;
            }
        }
        plain.into_inner()
    } else {
        stream
    };

    let started = Instant::now();
    let (secured, seen) = net::upgrade_seen(host, stream, target.trusted_cert.as_deref()).await;
    if let Some(der) = seen.der.as_deref() {
        let names = cert_names(der);
        report.certificate = Some(Certificate {
            subject: names.subject,
            issuer: names.issuer,
            not_after: names.not_after,
            fingerprint: net::fingerprint(der),
            trusted_by_system: seen.system_trusted == Some(true),
            trusted_by_you: seen.system_trusted == Some(false) && secured.is_ok(),
        });
    }
    let tls = match secured {
        Ok(tls) => tls,
        Err(err) => {
            report.failed("tls", started, &err);
            return report;
        }
    };
    {
        let (_, connection) = tls.get_ref();
        report.tls_version = connection.protocol_version().map(|v| format!("{v:?}"));
        report.cipher = connection
            .negotiated_cipher_suite()
            .map(|c| format!("{:?}", c.suite()));
    }
    report.passed(
        "tls",
        started,
        report.tls_version.clone().unwrap_or_default(),
    );

    let started = Instant::now();
    let mut secured = BufReader::new(tls);
    let capabilities = match target.protocol {
        Protocol::Imap => imap_capabilities(&mut secured, target.security).await,
        Protocol::Smtp => smtp_capabilities(&mut secured, target.security).await,
    };
    match capabilities {
        Ok(words) => {
            let (sign_in, offers) = split_sign_in(target.protocol, &words);
            report.sign_in = sign_in;
            report.offers = offers;
            report.passed("capabilities", started, format!("{} offered", words.len()));
        }
        Err(err) => report.failed("capabilities", started, &err),
    }
    // A polite goodbye; nothing depends on it.
    let bye: &[u8] = match target.protocol {
        Protocol::Imap => b"z LOGOUT\r\n",
        Protocol::Smtp => b"QUIT\r\n",
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), secured.get_mut().write_all(bye)).await;
    report
}

async fn line<S: AsyncRead + Unpin>(reader: &mut BufReader<S>) -> Result<String, MailError> {
    let mut buf = Vec::new();
    let read = tokio::time::timeout(STEP_TIMEOUT, async {
        let mut limited = (&mut *reader).take(MAX_LINE as u64);
        limited.read_until(b'\n', &mut buf).await
    })
    .await
    .map_err(|_| MailError::timeout("waiting for the server"))?
    .map_err(MailError::from)?;
    if read == 0 {
        return Err(MailError::new("closed", "The server closed the connection"));
    }
    Ok(String::from_utf8_lossy(&buf).trim_end().to_string())
}

async fn send<S: AsyncWrite + Unpin>(stream: &mut S, text: &str) -> Result<(), MailError> {
    tokio::time::timeout(STEP_TIMEOUT, stream.write_all(text.as_bytes()))
        .await
        .map_err(|_| MailError::timeout("writing to the server"))?
        .map_err(MailError::from)
}

/// Lines of an IMAP answer up to the tagged one. Untagged lines are kept.
async fn imap_answer<S: AsyncRead + Unpin>(
    reader: &mut BufReader<S>,
    tag: &str,
) -> Result<Vec<String>, MailError> {
    let mut lines = Vec::new();
    for _ in 0..MAX_LINES {
        let text = line(reader).await?;
        if let Some(rest) = text.strip_prefix(&format!("{tag} ")) {
            if rest.to_ascii_uppercase().starts_with("OK") {
                return Ok(lines);
            }
            return Err(MailError::new("server", rest));
        }
        lines.push(text);
    }
    Err(MailError::new("server", "The server's answer was too long"))
}

/// An SMTP reply: every line of it, the code checked.
async fn smtp_reply<S: AsyncRead + Unpin>(
    reader: &mut BufReader<S>,
    want: u16,
) -> Result<Vec<String>, MailError> {
    let mut lines = Vec::new();
    for _ in 0..MAX_LINES {
        let text = line(reader).await?;
        let code: u16 = text.get(..3).and_then(|c| c.parse().ok()).unwrap_or(0);
        let last = text.as_bytes().get(3) != Some(&b'-');
        lines.push(text.get(4..).unwrap_or_default().to_string());
        if last {
            if code != want {
                return Err(MailError::new("server", text));
            }
            return Ok(lines);
        }
    }
    Err(MailError::new("server", "The server's answer was too long"))
}

async fn starttls<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    protocol: Protocol,
) -> Result<(), MailError> {
    match protocol {
        Protocol::Imap => {
            let greeting = line(reader).await?;
            if !greeting.starts_with("* OK") && !greeting.starts_with("* PREAUTH") {
                return Err(MailError::new("server", greeting));
            }
            send(reader.get_mut(), "a STARTTLS\r\n").await?;
            imap_answer(reader, "a").await.map_err(|e| {
                MailError::new("tls", format!("STARTTLS was refused: {}", e.message))
            })?;
        }
        Protocol::Smtp => {
            smtp_reply(reader, 220).await?;
            send(reader.get_mut(), "EHLO localhost\r\n").await?;
            let offered = smtp_reply(reader, 250).await?;
            if !offered.iter().any(|l| l.eq_ignore_ascii_case("STARTTLS")) {
                return Err(MailError::new("tls", "The server does not offer STARTTLS"));
            }
            send(reader.get_mut(), "STARTTLS\r\n").await?;
            smtp_reply(reader, 220).await.map_err(|e| {
                MailError::new("tls", format!("STARTTLS was refused: {}", e.message))
            })?;
        }
    }
    Ok(())
}

async fn imap_capabilities<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    security: Security,
) -> Result<Vec<String>, MailError> {
    if security == Security::Tls {
        let greeting = line(reader).await?;
        if !greeting.starts_with("* OK") && !greeting.starts_with("* PREAUTH") {
            return Err(MailError::new("server", greeting));
        }
    }
    send(reader.get_mut(), "c CAPABILITY\r\n").await?;
    let lines = imap_answer(reader, "c").await?;
    Ok(lines
        .iter()
        .filter_map(|l| l.strip_prefix("* CAPABILITY "))
        .flat_map(|l| l.split_whitespace().map(str::to_string))
        .collect())
}

async fn smtp_capabilities<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    security: Security,
) -> Result<Vec<String>, MailError> {
    if security == Security::Tls {
        smtp_reply(reader, 220).await?;
    }
    send(reader.get_mut(), "EHLO localhost\r\n").await?;
    let mut lines = smtp_reply(reader, 250).await?;
    // The first line is the server's name, not an extension.
    if !lines.is_empty() {
        lines.remove(0);
    }
    Ok(lines)
}

/// Sign-in methods apart from the rest.
fn split_sign_in(protocol: Protocol, words: &[String]) -> (Vec<String>, Vec<String>) {
    let mut sign_in = Vec::new();
    let mut offers = Vec::new();
    for word in words {
        let upper = word.to_ascii_uppercase();
        match protocol {
            Protocol::Imap => match upper.strip_prefix("AUTH=") {
                Some(method) => sign_in.push(method.to_string()),
                None => offers.push(word.clone()),
            },
            Protocol::Smtp => match upper.strip_prefix("AUTH") {
                Some(rest) if rest.is_empty() || rest.starts_with(' ') || rest.starts_with('=') => {
                    sign_in.extend(
                        rest.trim_start_matches('=')
                            .split_whitespace()
                            .map(String::from),
                    )
                }
                _ => offers.push(word.clone()),
            },
        }
    }
    sign_in.sort();
    sign_in.dedup();
    (sign_in, offers)
}

// ---- reading a certificate, for display only ----
//
// Just enough DER to show who a certificate is for, who issued it and when it
// runs out. Nothing here decides trust: rustls and the system did that.

#[derive(Default, Debug, PartialEq)]
struct Names {
    subject: Option<String>,
    issuer: Option<String>,
    not_after: Option<String>,
}

/// One DER element: tag, contents, and what follows it.
fn element(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (first as usize, rest)
    } else {
        let count = (first & 0x7f) as usize;
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        let len = rest[..count]
            .iter()
            .fold(0usize, |acc, b| (acc << 8) | *b as usize);
        (len, &rest[count..])
    };
    if rest.len() < len {
        return None;
    }
    Some((tag, &rest[..len], &rest[len..]))
}

/// CN, or else O, of a Name.
fn name_text(name: &[u8]) -> Option<String> {
    const CN: &[u8] = &[0x55, 0x04, 0x03];
    const O: &[u8] = &[0x55, 0x04, 0x0a];
    let (mut cn, mut org) = (None, None);
    let mut sets = name;
    while let Some((_, set, rest)) = element(sets) {
        sets = rest;
        let mut pairs = set;
        while let Some((_, pair, rest)) = element(pairs) {
            pairs = rest;
            let Some((0x06, oid, value)) = element(pair) else {
                continue;
            };
            let Some((_, text, _)) = element(value) else {
                continue;
            };
            let text = String::from_utf8_lossy(text).to_string();
            if oid == CN {
                cn = Some(text);
            } else if oid == O {
                org = Some(text);
            }
        }
    }
    match (cn, org) {
        (Some(cn), Some(org)) if cn != org => Some(format!("{cn} ({org})")),
        (Some(cn), _) => Some(cn),
        (None, org) => org,
    }
}

/// UTCTime (YYMMDDHHMMSSZ) or GeneralizedTime (YYYYMMDDHHMMSSZ).
fn time_text(tag: u8, raw: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(raw).ok()?;
    let digits = text.trim_end_matches('Z');
    let full = match (tag, digits.len()) {
        (0x17, 12) => {
            let year: u32 = digits[..2].parse().ok()?;
            format!("{}{}", if year >= 50 { 19 } else { 20 }, digits)
        }
        (0x18, 14) => digits.to_string(),
        _ => return None,
    };
    if !full.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!(
        "{}-{}-{} {}:{}:{} UTC",
        &full[0..4],
        &full[4..6],
        &full[6..8],
        &full[8..10],
        &full[10..12],
        &full[12..14]
    ))
}

fn cert_names(der: &[u8]) -> Names {
    (|| {
        let (_, cert, _) = element(der)?;
        let (_, tbs, _) = element(cert)?;
        let mut rest = tbs;
        // [0] version, when present
        if rest.first() == Some(&0xa0) {
            rest = element(rest)?.2;
        }
        let (_, _serial, rest) = element(rest)?;
        let (_, _algorithm, rest) = element(rest)?;
        let (_, issuer, rest) = element(rest)?;
        let (_, validity, rest) = element(rest)?;
        let (_, subject, _) = element(rest)?;
        let (_, _, after) = element(validity)?;
        let (tag, not_after, _) = element(after)?;
        Some(Names {
            subject: name_text(subject),
            issuer: name_text(issuer),
            not_after: time_text(tag, not_after),
        })
    })()
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A DER element with a short or long length.
    fn der(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        if body.len() < 0x80 {
            out.push(body.len() as u8);
        } else {
            out.push(0x82);
            out.extend_from_slice(&(body.len() as u16).to_be_bytes());
        }
        out.extend_from_slice(body);
        out
    }

    fn name(pairs: &[(&[u8], &str)]) -> Vec<u8> {
        let sets: Vec<u8> = pairs
            .iter()
            .flat_map(|(oid, text)| {
                let pair = [der(0x06, oid), der(0x0c, text.as_bytes())].concat();
                der(0x31, &der(0x30, &pair))
            })
            .collect();
        der(0x30, &sets)
    }

    #[test]
    fn reads_who_a_certificate_is_for_and_when_it_runs_out() {
        let validity = der(
            0x30,
            &[der(0x17, b"260101000000Z"), der(0x18, b"20271231235959Z")].concat(),
        );
        let tbs = der(
            0x30,
            &[
                der(0xa0, &der(0x02, &[2])),
                der(0x02, &[1, 2, 3]),
                der(0x30, &der(0x06, &[0x2a, 0x86])),
                name(&[
                    (&[0x55, 0x04, 0x0a], "Example CA"),
                    (&[0x55, 0x04, 0x03], "Example Root"),
                ]),
                validity,
                name(&[(&[0x55, 0x04, 0x03], "mail.example.com")]),
                der(0x30, &[0; 200]),
            ]
            .concat(),
        );
        let cert = der(0x30, &[tbs, der(0x30, &[]), der(0x03, &[0])].concat());
        assert_eq!(
            cert_names(&cert),
            Names {
                subject: Some("mail.example.com".into()),
                issuer: Some("Example Root (Example CA)".into()),
                not_after: Some("2027-12-31 23:59:59 UTC".into()),
            }
        );
    }

    #[test]
    fn something_that_is_not_a_certificate_reads_as_nothing() {
        assert_eq!(cert_names(b""), Names::default());
        assert_eq!(
            cert_names(&[0x30, 0x84, 0xff, 0xff, 0xff, 0xff]),
            Names::default()
        );
        assert_eq!(
            cert_names(&der(0x30, &der(0x30, &[0x02]))),
            Names::default()
        );
    }

    #[test]
    fn sign_in_methods_are_told_apart_from_the_rest() {
        let words = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let (sign_in, offers) = split_sign_in(
            Protocol::Imap,
            &words(&["IMAP4rev1", "AUTH=PLAIN", "AUTH=XOAUTH2", "IDLE"]),
        );
        assert_eq!(sign_in, vec!["PLAIN", "XOAUTH2"]);
        assert_eq!(offers, vec!["IMAP4rev1", "IDLE"]);
        let (sign_in, offers) = split_sign_in(
            Protocol::Smtp,
            &words(&[
                "PIPELINING",
                "AUTH PLAIN LOGIN",
                "AUTH=LOGIN",
                "SIZE 35882577",
            ]),
        );
        assert_eq!(sign_in, vec!["LOGIN", "PLAIN"]);
        assert_eq!(offers, vec!["PIPELINING", "SIZE 35882577"]);
    }
}
