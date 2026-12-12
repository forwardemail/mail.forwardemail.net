//! Sending a message through an SMTP server.
//!
//! The webview builds the whole message and hands it over as bytes, the same
//! bytes it then saves to Sent, so nothing here writes a header. This module
//! only speaks the protocol: greeting, EHLO, STARTTLS, sign-in, envelope and
//! the message.
//!
//! One connection per message. A send is never repeated on its own: once the
//! message has been handed over and the answer is lost, the caller is told
//! the outcome is unknown, because sending again could deliver it twice.

use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use super::error::MailError;
use super::imap::{Auth, ImapSettings, Security};
use super::net;
use super::scram::{self, Scram};

/// An outgoing server is described by the same fields as an incoming one.
pub type SmtpSettings = ImapSettings;

/// The greeting, EHLO and sign-in. Shorter than RFC 5321 asks for (five
/// minutes), because a person is waiting on these when settings are tested.
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);
// The waits of RFC 5321 section 4.5.3.2. A server may look up each recipient
// before it answers, and scans the whole message before it accepts it.
const ENVELOPE_TIMEOUT: Duration = Duration::from_secs(300);
const DATA_TIMEOUT: Duration = Duration::from_secs(120);
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(600);
/// How long one piece of the message may take to leave before the
/// connection counts as stuck.
const BLOCK_TIMEOUT: Duration = Duration::from_secs(180);
const BLOCK: usize = 64 * 1024;
/// How long the whole message may take to upload. The outbox waits this
/// long, and the wait for the answer, before it takes a send for abandoned
/// (outbox-service.js, SMTP_SEND_MAX_MS).
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_REPLY_LINES: usize = 64;
const MAX_LINE: u64 = 2048;
pub const MAX_RECIPIENTS: usize = 500;

#[derive(Debug)]
pub(super) struct Reply {
    pub(super) code: u16,
    lines: Vec<String>,
}

impl Reply {
    fn text(&self) -> String {
        self.lines.join(" ")
    }

    /// Microsoft 365 answers a sign-in with 535 5.7.139 "SmtpClientAuthentication
    /// is disabled for the Tenant" (or "for the Mailbox") when its admin has
    /// turned sending from mail apps off. The password or token was fine, so
    /// it is not "auth": signing in again will not help, the admin has to.
    fn sending_turned_off(&self) -> bool {
        self.text().contains("SmtpClientAuthentication")
    }

    /// The server said no. 5xx will not change on a retry, 4xx might.
    fn refusal(&self) -> MailError {
        if self.sending_turned_off() {
            return MailError::new("smtp_off", format!("{} {}", self.code, self.text()));
        }
        let kind = match self.code {
            530 | 534 | 535 | 538 => "auth",
            500..=599 => "rejected",
            _ => "busy",
        };
        MailError::new(kind, format!("{} {}", self.code, self.text()))
    }

    /// The server did not take one recipient. 5xx is final: the address is
    /// wrong or not allowed. 4xx is for now (greylisting, a full mailbox, a
    /// server that is busy), so the message is worth sending again later.
    fn recipient_refusal(&self, index: usize) -> MailError {
        let text = format!("{} {}", self.code, self.text());
        if (400..500).contains(&self.code) {
            return MailError {
                recipient: Some(index),
                ..MailError::new("busy", text)
            };
        }
        MailError::recipient(index, text)
    }
}

#[derive(Debug, Default, PartialEq)]
pub(super) struct Capabilities {
    starttls: bool,
    auth_plain: bool,
    auth_login: bool,
    auth_xoauth2: bool,
    auth_scram: bool,
    /// The largest message the server takes, when it says.
    size: Option<u64>,
    smtputf8: bool,
    eight_bit: bool,
}

impl Capabilities {
    fn from_ehlo(reply: &Reply) -> Self {
        let mut caps = Capabilities::default();
        // The first line is the server's name.
        for line in reply.lines.iter().skip(1) {
            let upper = line.to_ascii_uppercase();
            let mut words = upper.split([' ', '=']).filter(|w| !w.is_empty());
            match words.next() {
                Some("STARTTLS") => caps.starttls = true,
                Some("SMTPUTF8") => caps.smtputf8 = true,
                Some("8BITMIME") => caps.eight_bit = true,
                Some("SIZE") => caps.size = words.next().and_then(|n| n.parse().ok()),
                Some("AUTH") => {
                    for mechanism in words {
                        match mechanism {
                            "PLAIN" => caps.auth_plain = true,
                            "LOGIN" => caps.auth_login = true,
                            "XOAUTH2" => caps.auth_xoauth2 = true,
                            scram::MECHANISM => caps.auth_scram = true,
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        caps
    }
}

pub(super) struct Conn<S> {
    io: BufReader<S>,
}

impl<S: AsyncRead + AsyncWrite + Unpin> Conn<S> {
    pub(super) fn new(stream: S) -> Self {
        Self {
            io: BufReader::new(stream),
        }
    }

    async fn read_reply(&mut self, limit: Duration) -> Result<Reply, MailError> {
        tokio::time::timeout(limit, self.read_reply_lines())
            .await
            .map_err(|_| MailError::timeout("waiting for the server"))?
    }

    async fn read_reply_lines(&mut self) -> Result<Reply, MailError> {
        let mut lines = Vec::new();
        loop {
            let mut raw = Vec::new();
            let read = (&mut self.io)
                .take(MAX_LINE + 1)
                .read_until(b'\n', &mut raw)
                .await?;
            if read == 0 {
                return Err(MailError::new("closed", "The server closed the connection"));
            }
            if raw.last() != Some(&b'\n') {
                return Err(MailError::new(
                    "server",
                    "The server sent a line that is too long",
                ));
            }
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim_end_matches(['\r', '\n']);
            let code = line
                .get(..3)
                .filter(|digits| digits.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|digits| digits.parse::<u16>().ok())
                .ok_or_else(|| {
                    MailError::new("server", "The server sent an answer that is not SMTP")
                })?;
            let more = line.as_bytes().get(3) == Some(&b'-');
            lines.push(line.get(4..).unwrap_or("").to_string());
            if !more {
                return Ok(Reply { code, lines });
            }
            if lines.len() >= MAX_REPLY_LINES {
                return Err(MailError::new(
                    "server",
                    "The server sent an answer that is too long",
                ));
            }
        }
    }

    async fn write(&mut self, bytes: &[u8]) -> Result<(), MailError> {
        let io = self.io.get_mut();
        tokio::time::timeout(BLOCK_TIMEOUT, async {
            io.write_all(bytes).await?;
            io.flush().await
        })
        .await
        .map_err(|_| MailError::timeout("sending to the server"))?
        .map_err(MailError::from)
    }

    /// Send something long a piece at a time. Each piece has its own wait,
    /// so a large message on a slow line is not cut off while it is still
    /// moving, only when it stops.
    async fn write_all(&mut self, bytes: &[u8]) -> Result<(), MailError> {
        tokio::time::timeout(UPLOAD_TIMEOUT, async {
            for block in bytes.chunks(BLOCK) {
                self.write(block).await?;
            }
            Ok(())
        })
        .await
        .map_err(|_| MailError::timeout("sending to the server"))?
    }

    pub(super) async fn command(&mut self, line: &str) -> Result<Reply, MailError> {
        self.command_within(line, REPLY_TIMEOUT).await
    }

    async fn command_within(&mut self, line: &str, limit: Duration) -> Result<Reply, MailError> {
        self.write(format!("{line}\r\n").as_bytes()).await?;
        self.read_reply(limit).await
    }

    /// The stream back, to upgrade it to TLS. Anything the server sent after
    /// its go-ahead arrived before encryption, so it is not trusted and the
    /// connection is dropped.
    pub(super) fn into_inner(self) -> Result<S, MailError> {
        if !self.io.buffer().is_empty() {
            return Err(MailError::new(
                "tls",
                "The server sent data before the connection was secured",
            ));
        }
        Ok(self.io.into_inner())
    }
}

pub(super) async fn greeting<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
) -> Result<(), MailError> {
    let reply = conn.read_reply(REPLY_TIMEOUT).await?;
    if reply.code != 220 {
        return Err(reply.refusal());
    }
    Ok(())
}

pub(super) async fn ehlo<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
) -> Result<Capabilities, MailError> {
    // An address literal instead of this computer's name, which is nobody's
    // business and often not a valid host name anyway.
    let reply = conn.command("EHLO [127.0.0.1]").await?;
    if reply.code != 250 {
        return Err(reply.refusal());
    }
    Ok(Capabilities::from_ehlo(&reply))
}

fn b64(value: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(value)
}

pub(super) async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
    caps: &Capabilities,
    username: &str,
    password: &str,
    auth: Auth,
) -> Result<(), MailError> {
    let wrong = |reply: &Reply| {
        let kind = if reply.sending_turned_off() {
            "smtp_off"
        } else if (400..500).contains(&reply.code) {
            // 454 and its kind: the server could not check the password just
            // now. Asking the person to sign in again would be wrong.
            "busy"
        } else {
            "auth"
        };
        MailError::new(kind, format!("{} {}", reply.code, reply.text()))
    };
    if auth == Auth::Xoauth2 {
        if !caps.auth_xoauth2 {
            return Err(MailError::new(
                "unsupported",
                "The server does not offer sign-in with a token",
            ));
        }
        let token = b64(super::oauth::xoauth2(username, password).as_bytes());
        let mut reply = conn.command(&format!("AUTH XOAUTH2 {token}")).await?;
        // A refusal comes as an explanation first, which wants an empty
        // answer before the server says no.
        if reply.code == 334 {
            reply = conn.command("").await?;
        }
        return if reply.code == 235 {
            Ok(())
        } else {
            Err(wrong(&reply))
        };
    }
    if caps.auth_plain {
        let token = b64(format!("\0{username}\0{password}").as_bytes());
        let reply = conn.command(&format!("AUTH PLAIN {token}")).await?;
        return if reply.code == 235 {
            Ok(())
        } else {
            Err(wrong(&reply))
        };
    }
    if caps.auth_login {
        let reply = conn.command("AUTH LOGIN").await?;
        if reply.code != 334 {
            return Err(wrong(&reply));
        }
        let reply = conn.command(&b64(username.as_bytes())).await?;
        if reply.code != 334 {
            return Err(wrong(&reply));
        }
        let reply = conn.command(&b64(password.as_bytes())).await?;
        return if reply.code == 235 {
            Ok(())
        } else {
            Err(wrong(&reply))
        };
    }
    // Only when no plain way is offered: see scram.rs.
    if caps.auth_scram {
        let said = |reply: &Reply| {
            base64::engine::general_purpose::STANDARD
                .decode(reply.text().trim())
                .ok()
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .ok_or_else(|| MailError::new("server", "The server's sign-in answer is not valid"))
        };
        let mut scram = Scram::new(username, password)?;
        let first = b64(scram.first().as_bytes());
        let reply = conn
            .command(&format!("AUTH {} {first}", scram::MECHANISM))
            .await?;
        if reply.code != 334 {
            return Err(wrong(&reply));
        }
        let proof = scram.respond(&said(&reply)?)?;
        let reply = conn.command(&b64(proof.as_bytes())).await?;
        if reply.code != 334 {
            return Err(wrong(&reply));
        }
        // The server shows that it knows the password too, then waits for
        // an empty line before it says yes.
        scram.check(&said(&reply)?)?;
        let reply = conn.command("").await?;
        return if reply.code == 235 {
            Ok(())
        } else {
            Err(wrong(&reply))
        };
    }
    Err(MailError::new(
        "unsupported",
        "The server does not offer sign-in with a password",
    ))
}

/// An address that can go inside the angle brackets of MAIL FROM or RCPT TO.
/// A space, a bracket or a line break would change the command.
pub fn valid_address(address: &str) -> bool {
    !address.is_empty()
        && address.len() <= 320
        && address.contains('@')
        && !address
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '<' || c == '>')
}

/// The line that ends a message.
const END_OF_DATA: &[u8] = b".\r\n";

/// The message as it goes on the wire: every line ends CRLF, and a line that
/// starts with a dot gets a second one so it cannot end the message early.
/// The last line is END_OF_DATA.
fn wire_body(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + message.len() / 40 + 8);
    let mut at_line_start = true;
    let mut bytes = message.iter().copied().peekable();
    while let Some(byte) = bytes.next() {
        match byte {
            b'\r' | b'\n' => {
                if byte == b'\r' && bytes.peek() == Some(&b'\n') {
                    bytes.next();
                }
                out.extend_from_slice(b"\r\n");
                at_line_start = true;
            }
            _ => {
                if at_line_start && byte == b'.' {
                    out.push(b'.');
                }
                out.push(byte);
                at_line_start = false;
            }
        }
    }
    if !at_line_start {
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(END_OF_DATA);
    out
}

pub(super) async fn deliver<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
    caps: &Capabilities,
    from: &str,
    recipients: &[String],
    message: &[u8],
) -> Result<(), MailError> {
    if !valid_address(from) {
        return Err(MailError::input("The From address is not valid"));
    }
    if recipients.is_empty() || recipients.len() > MAX_RECIPIENTS {
        return Err(MailError::input(
            "The message has no recipients or too many",
        ));
    }
    if let Some(index) = recipients.iter().position(|r| !valid_address(r)) {
        return Err(MailError::recipient(index, "That address is not valid"));
    }
    if message.is_empty() {
        return Err(MailError::input("The message is empty"));
    }
    if caps
        .size
        .is_some_and(|max| max > 0 && message.len() as u64 > max)
    {
        return Err(MailError::new(
            "rejected",
            "The message is larger than the server accepts",
        ));
    }

    let mut mail = format!("MAIL FROM:<{from}>");
    if caps.size.is_some() {
        mail.push_str(&format!(" SIZE={}", message.len()));
    }
    if caps.eight_bit && !message.is_ascii() {
        mail.push_str(" BODY=8BITMIME");
    }
    if !from.is_ascii() || recipients.iter().any(|r| !r.is_ascii()) {
        if !caps.smtputf8 {
            return Err(MailError::new(
                "rejected",
                "The server does not accept addresses with non-English letters",
            ));
        }
        mail.push_str(" SMTPUTF8");
    }
    let reply = conn.command_within(&mail, ENVELOPE_TIMEOUT).await?;
    if reply.code != 250 {
        return Err(reply.refusal());
    }

    // One refused recipient stops the whole message. Sending to the rest
    // would leave the writer believing everyone got it.
    for (index, recipient) in recipients.iter().enumerate() {
        let reply = conn
            .command_within(&format!("RCPT TO:<{recipient}>"), ENVELOPE_TIMEOUT)
            .await?;
        if reply.code != 250 && reply.code != 251 {
            let _ = conn.command("RSET").await;
            return Err(reply.recipient_refusal(index));
        }
    }

    let reply = conn.command_within("DATA", DATA_TIMEOUT).await?;
    if reply.code != 354 {
        return Err(reply.refusal());
    }

    // A server only has a message once it has read the line that ends it
    // (RFC 5321 section 4.1.1.4). If the connection fails before that line
    // is sent, nothing was delivered and sending again is safe.
    let wire = wire_body(message);
    let (body, end) = wire.split_at(wire.len() - END_OF_DATA.len());
    conn.write_all(body).await?;

    // From here the server may have the message even if we never hear back.
    // Anything but a reply that could be read is unconfirmed, not only a lost
    // connection: a reply line too long to read or a broken TLS record says
    // nothing about whether the message was taken, and sending it again
    // could deliver it twice.
    let unconfirmed = |err: MailError| {
        log::warn!("[smtp] no readable answer after the message: {}", err.kind);
        MailError::new(
            "unconfirmed",
            "The server did not confirm the message. It may have been sent.",
        )
    };
    conn.write(end).await.map_err(unconfirmed)?;
    let reply = conn.read_reply(ACCEPT_TIMEOUT).await.map_err(unconfirmed)?;
    if reply.code != 250 {
        return Err(reply.refusal());
    }
    Ok(())
}

async fn quit<S: AsyncRead + AsyncWrite + Unpin>(conn: &mut Conn<S>) {
    let _ = tokio::time::timeout(Duration::from_secs(5), conn.command("QUIT")).await;
}

/// Connect, secure the connection and sign in.
async fn open(
    settings: &SmtpSettings,
) -> Result<(Conn<TlsStream<TcpStream>>, Capabilities), MailError> {
    settings.validate()?;
    let host = settings.host.trim();
    let (mut conn, caps) = match settings.security {
        Security::Tls => {
            let stream = net::connect_tls(
                host,
                settings.port,
                settings.allow_local,
                settings.trusted_cert.as_deref(),
            )
            .await?;
            let mut conn = Conn::new(stream);
            greeting(&mut conn).await?;
            let caps = ehlo(&mut conn).await?;
            (conn, caps)
        }
        Security::Starttls => {
            let stream = net::connect_plain(host, settings.port, settings.allow_local).await?;
            let mut plain = Conn::new(stream);
            greeting(&mut plain).await?;
            // The password is never sent on a connection that stayed plain.
            if !ehlo(&mut plain).await?.starttls {
                return Err(MailError::new("tls", "The server does not offer STARTTLS"));
            }
            let reply = plain.command("STARTTLS").await?;
            if reply.code != 220 {
                return Err(MailError::new(
                    "tls",
                    format!(
                        "The server refused STARTTLS: {} {}",
                        reply.code,
                        reply.text()
                    ),
                ));
            }
            let stream =
                net::upgrade(host, plain.into_inner()?, settings.trusted_cert.as_deref()).await?;
            let mut conn = Conn::new(stream);
            // What the server offered before TLS could have been tampered
            // with, so ask again.
            let caps = ehlo(&mut conn).await?;
            (conn, caps)
        }
    };
    authenticate(
        &mut conn,
        &caps,
        &settings.username,
        &settings.password,
        settings.auth,
    )
    .await?;
    Ok((conn, caps))
}

/// Sign in and out again, to check settings before they are saved.
pub async fn test(settings: &SmtpSettings) -> Result<(), MailError> {
    let (mut conn, _) = open(settings).await?;
    quit(&mut conn).await;
    Ok(())
}

pub async fn send(
    settings: &SmtpSettings,
    from: &str,
    recipients: &[String],
    message: &[u8],
) -> Result<(), MailError> {
    let (mut conn, caps) = open(settings).await?;
    let result = deliver(&mut conn, &caps, from, recipients, message).await;
    // Say goodbye whenever the server is still there to hear it, also after
    // it refused the message (RFC 5321 section 4.1.1.10).
    let gone = matches!(&result, Err(err) if err.is_connection() || err.kind == "unconfirmed");
    if !gone {
        quit(&mut conn).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::DuplexStream;

    /// A server that follows a script. Each step waits for one line from the
    /// client (or, after the DATA go-ahead, for the whole message) and sends
    /// the reply. Returns everything the client sent.
    async fn serve(mut io: DuplexStream, greeting: &str, replies: Vec<&str>) -> String {
        let mut seen = Vec::new();
        io.write_all(greeting.as_bytes()).await.unwrap();
        let mut in_data = false;
        for reply in replies {
            let end: &[u8] = if in_data { b"\r\n.\r\n" } else { b"\r\n" };
            let start = seen.len();
            while !seen[start..].ends_with(end) {
                let mut byte = [0u8; 1];
                if io.read_exact(&mut byte).await.is_err() {
                    return String::from_utf8_lossy(&seen).into_owned();
                }
                seen.push(byte[0]);
            }
            in_data = reply.starts_with("354");
            if reply.is_empty() {
                // Hang up without answering.
                break;
            }
            io.write_all(reply.as_bytes()).await.unwrap();
        }
        drop(io);
        String::from_utf8_lossy(&seen).into_owned()
    }

    fn run<F: std::future::Future>(fut: F) -> F::Output {
        tauri::async_runtime::block_on(fut)
    }

    fn all_caps() -> Capabilities {
        Capabilities {
            auth_plain: true,
            size: Some(1000),
            ..Capabilities::default()
        }
    }

    fn to(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn reads_what_the_server_offers() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(
                server,
                "220 mx.example.net ESMTP ready\r\n",
                vec!["250-mx.example.net\r\n250-SIZE 52428800\r\n250-8BITMIME\r\n250-STARTTLS\r\n250-AUTH LOGIN PLAIN\r\n250 SMTPUTF8\r\n"],
            ));
            let mut conn = Conn::new(client);
            greeting(&mut conn).await.unwrap();
            let caps = ehlo(&mut conn).await.unwrap();
            assert_eq!(
                caps,
                Capabilities {
                    starttls: true,
                    auth_plain: true,
                    auth_login: true,
                    auth_xoauth2: false,
                    auth_scram: false,
                    size: Some(52_428_800),
                    smtputf8: true,
                    eight_bit: true,
                }
            );
            drop(conn);
            assert_eq!(script.await.unwrap(), "EHLO [127.0.0.1]\r\n");
        });
    }

    #[test]
    fn a_server_that_is_not_ready_is_an_error() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            tokio::spawn(serve(server, "554 no service for you\r\n", vec![]));
            let mut conn = Conn::new(client);
            let err = greeting(&mut conn).await.unwrap_err();
            assert_eq!(err.kind, "rejected");
        });
    }

    #[test]
    fn signs_in_with_plain() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(server, "", vec!["235 2.7.0 accepted\r\n"]));
            let mut conn = Conn::new(client);
            authenticate(&mut conn, &all_caps(), "ada", "s3cret", Auth::Password)
                .await
                .unwrap();
            drop(conn);
            // base64 of "\0ada\0s3cret"
            assert_eq!(script.await.unwrap(), "AUTH PLAIN AGFkYQBzM2NyZXQ=\r\n");
        });
    }

    #[test]
    fn signs_in_with_login_when_plain_is_not_offered() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(
                server,
                "",
                vec!["334 VXNlcm5hbWU6\r\n", "334 UGFzc3dvcmQ6\r\n", "235 ok\r\n"],
            ));
            let caps = Capabilities {
                auth_login: true,
                ..Capabilities::default()
            };
            let mut conn = Conn::new(client);
            authenticate(&mut conn, &caps, "ada", "s3cret", Auth::Password)
                .await
                .unwrap();
            drop(conn);
            assert_eq!(script.await.unwrap(), "AUTH LOGIN\r\nYWRh\r\nczNjcmV0\r\n");
        });
    }

    #[test]
    fn a_server_with_only_scram_is_refused_a_proof_it_cannot_match() {
        run(async {
            // A made-up server cannot know the nonce this sign-in picks, so
            // its challenge is not a continuation of it and nothing more is
            // sent: no proof made from the password leaves the app.
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(
                server,
                "",
                vec!["334 cj1zb21lb25lLWVsc2Uscz1XMjJaYUowU05ZN3NvRXNVRWpiNmdRPT0saT00MDk2\r\n"],
            ));
            let caps = Capabilities::from_ehlo(&Reply {
                code: 250,
                lines: vec!["mx.example.net".into(), "AUTH SCRAM-SHA-256 GSSAPI".into()],
            });
            assert!(caps.auth_scram && !caps.auth_plain && !caps.auth_login);
            let mut conn = Conn::new(client);
            let err = authenticate(&mut conn, &caps, "ada", "s3cret", Auth::Password)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "server");
            drop(conn);
            let sent = script.await.unwrap();
            assert!(sent.starts_with("AUTH SCRAM-SHA-256 biws"), "{sent}");
            assert_eq!(sent.lines().count(), 1, "{sent}");
        });
    }

    #[test]
    fn a_wrong_password_is_an_auth_error() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            tokio::spawn(serve(
                server,
                "",
                vec!["535 5.7.8 authentication failed\r\n"],
            ));
            let mut conn = Conn::new(client);
            let err = authenticate(&mut conn, &all_caps(), "ada", "nope", Auth::Password)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "auth");
            assert!(!err.message.contains("nope"));
        });
    }

    #[test]
    fn sending_turned_off_by_a_microsoft_admin_is_not_a_wrong_password() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            tokio::spawn(serve(
                server,
                "",
                vec!["535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant. Visit https://aka.ms/smtp_auth_disabled for more information.\r\n"],
            ));
            let caps = Capabilities {
                auth_xoauth2: true,
                ..Capabilities::default()
            };
            let mut conn = Conn::new(client);
            let err = authenticate(&mut conn, &caps, "ada@contoso.com", "token", Auth::Xoauth2)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "smtp_off");
        });
    }

    #[test]
    fn signs_in_with_a_token() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(server, "", vec!["235 2.7.0 accepted\r\n"]));
            let caps = Capabilities {
                auth_plain: true,
                auth_xoauth2: true,
                ..Capabilities::default()
            };
            let mut conn = Conn::new(client);
            authenticate(
                &mut conn,
                &caps,
                "ada@example.com",
                "ya29.a0",
                Auth::Xoauth2,
            )
            .await
            .unwrap();
            drop(conn);
            // base64 of "user=ada@example.com^Aauth=Bearer ya29.a0^A^A"
            assert_eq!(
                script.await.unwrap(),
                "AUTH XOAUTH2 dXNlcj1hZGFAZXhhbXBsZS5jb20BYXV0aD1CZWFyZXIgeWEyOS5hMAEB\r\n"
            );
        });
    }

    #[test]
    fn a_refused_token_is_an_auth_error_after_the_servers_explanation() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(
                server,
                "",
                vec![
                    "334 eyJzdGF0dXMiOiI0MDEifQ==\r\n",
                    "535 5.7.8 Username and Password not accepted\r\n",
                ],
            ));
            let caps = Capabilities {
                auth_xoauth2: true,
                ..Capabilities::default()
            };
            let mut conn = Conn::new(client);
            let err = authenticate(
                &mut conn,
                &caps,
                "ada@example.com",
                "expired",
                Auth::Xoauth2,
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "auth");
            drop(conn);
            assert!(script.await.unwrap().ends_with("AEB\r\n\r\n"));
        });
    }

    #[test]
    fn a_token_is_never_sent_as_a_password() {
        run(async {
            let (client, _server) = tokio::io::duplex(4096);
            let mut conn = Conn::new(client);
            // The server offers passwords only.
            let err = authenticate(&mut conn, &all_caps(), "ada", "ya29.a0", Auth::Xoauth2)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "unsupported");
        });
    }

    #[test]
    fn no_password_mechanism_is_not_reported_as_a_wrong_password() {
        run(async {
            let (client, _server) = tokio::io::duplex(4096);
            let mut conn = Conn::new(client);
            let err = authenticate(
                &mut conn,
                &Capabilities::default(),
                "ada",
                "s3cret",
                Auth::Password,
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "unsupported");
        });
    }

    #[test]
    fn hands_over_the_envelope_and_the_message() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(
                server,
                "",
                vec![
                    "250 ok\r\n",
                    "250 ok\r\n",
                    "250 ok\r\n",
                    "354 go ahead\r\n",
                    "250 2.0.0 queued as 4F2A\r\n",
                ],
            ));
            let mut conn = Conn::new(client);
            let message =
                b"Subject: Lunch\nTo: bob@example.org\n\nSee you at noon.\n.hidden line\n..";
            deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org", "carol@example.org"]),
                message,
            )
            .await
            .unwrap();
            drop(conn);
            assert_eq!(
                script.await.unwrap(),
                concat!(
                    "MAIL FROM:<ada@example.com> SIZE=68\r\n",
                    "RCPT TO:<bob@example.org>\r\n",
                    "RCPT TO:<carol@example.org>\r\n",
                    "DATA\r\n",
                    "Subject: Lunch\r\n",
                    "To: bob@example.org\r\n",
                    "\r\n",
                    "See you at noon.\r\n",
                    "..hidden line\r\n",
                    "...\r\n",
                    ".\r\n",
                )
            );
        });
    }

    #[test]
    fn a_refused_recipient_stops_the_message() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            let script = tokio::spawn(serve(
                server,
                "",
                vec![
                    "250 ok\r\n",
                    "250 ok\r\n",
                    "550 5.1.1 no such user\r\n",
                    "250 reset\r\n",
                ],
            ));
            let mut conn = Conn::new(client);
            let err = deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org", "nobody@example.org"]),
                b"Subject: Hi\r\n\r\nHello\r\n",
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "recipient");
            assert_eq!(err.recipient, Some(1));
            drop(conn);
            let sent = script.await.unwrap();
            assert!(sent.ends_with("RSET\r\n"), "{sent}");
            assert!(!sent.contains("DATA"), "{sent}");
        });
    }

    #[test]
    fn a_recipient_refused_for_now_can_be_sent_again_later() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            // Greylisting, as Postfix with postgrey answers a first attempt.
            let script = tokio::spawn(serve(
                server,
                "",
                vec![
                    "250 2.1.0 Ok\r\n",
                    "450 4.2.0 <bob@example.org>: Recipient address rejected: Greylisted, see http://postgrey.schweikert.ch/help/example.org.html\r\n",
                    "250 2.0.0 Ok\r\n",
                ],
            ));
            let mut conn = Conn::new(client);
            let err = deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org"]),
                b"Subject: Hi\r\n\r\nHello\r\n",
            )
            .await
            .unwrap_err();
            // Not "recipient": that kind tells the outbox to give up.
            assert_eq!(err.kind, "busy");
            assert_eq!(err.recipient, Some(0));
            assert!(err.message.starts_with("450 4.2.0"), "{}", err.message);
            drop(conn);
            let sent = script.await.unwrap();
            assert!(sent.ends_with("RSET\r\n"), "{sent}");
            assert!(!sent.contains("DATA"), "{sent}");
        });
    }

    #[test]
    fn a_server_that_cannot_check_the_password_just_now_is_not_a_wrong_password() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            tokio::spawn(serve(
                server,
                "",
                vec!["454 4.7.0 Temporary authentication failure: Connection lost to authentication server\r\n"],
            ));
            let mut conn = Conn::new(client);
            let err = authenticate(&mut conn, &all_caps(), "ada", "s3cret", Auth::Password)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "busy");
        });
    }

    #[test]
    fn a_connection_lost_part_way_through_the_message_sent_nothing() {
        run(async {
            // Room for the commands but not for the message, so the upload
            // stops when the server goes away in the middle of it.
            let (client, mut server) = tokio::io::duplex(1024);
            let script = tokio::spawn(async move {
                let mut seen = Vec::new();
                let mut buf = [0u8; 256];
                for reply in ["250 ok\r\n", "250 ok\r\n", "354 go ahead\r\n"] {
                    while !seen.ends_with(b"\r\n") {
                        let n = server.read(&mut buf).await.unwrap();
                        seen.extend_from_slice(&buf[..n]);
                    }
                    seen.clear();
                    server.write_all(reply.as_bytes()).await.unwrap();
                }
                // Read a little of the message, then hang up.
                let n = server.read(&mut buf).await.unwrap();
                drop(server);
                n
            });
            let mut conn = Conn::new(client);
            let mut message = b"Subject: Photos\r\n\r\n".to_vec();
            message.extend(
                std::iter::repeat_n(b"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\r\n", 4000).flatten(),
            );
            let caps = Capabilities {
                auth_plain: true,
                ..Capabilities::default()
            };
            let err = deliver(
                &mut conn,
                &caps,
                "ada@example.com",
                &to(&["bob@example.org"]),
                &message,
            )
            .await
            .unwrap_err();
            assert!(script.await.unwrap() > 0);
            // The line that ends the message never left, so the server has
            // nothing to deliver. "unconfirmed" would stop the outbox from
            // trying again and tell the writer it may have been sent.
            assert!(err.is_connection(), "{}", err.kind);
        });
    }

    #[test]
    fn a_lost_answer_after_the_message_is_unconfirmed() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            tokio::spawn(serve(
                server,
                "",
                vec!["250 ok\r\n", "250 ok\r\n", "354 go ahead\r\n", ""],
            ));
            let mut conn = Conn::new(client);
            let err = deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org"]),
                b"Subject: Hi\r\n\r\nHello\r\n",
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "unconfirmed");
        });
    }

    #[test]
    fn an_answer_after_the_message_that_cannot_be_read_is_unconfirmed() {
        // The server queued the message, then sent a reply line far longer
        // than any SMTP reply may be. Sending again would deliver it twice.
        let long = format!("250 {}\r\n", "q".repeat(5000));
        run(async move {
            let (client, server) = tokio::io::duplex(16384);
            let replies: Vec<&str> = vec!["250 ok\r\n", "250 ok\r\n", "354 go ahead\r\n", &long];
            let replies: Vec<String> = replies.into_iter().map(String::from).collect();
            tokio::spawn(async move {
                let refs: Vec<&str> = replies.iter().map(String::as_str).collect();
                serve(server, "", refs).await
            });
            let mut conn = Conn::new(client);
            let err = deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org"]),
                b"Subject: Hi\r\n\r\nHello\r\n",
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "unconfirmed");
        });
    }

    #[test]
    fn a_refusal_after_the_message_is_still_a_refusal() {
        run(async {
            let (client, server) = tokio::io::duplex(4096);
            tokio::spawn(serve(
                server,
                "",
                vec![
                    "250 ok\r\n",
                    "250 ok\r\n",
                    "354 go ahead\r\n",
                    "554 5.7.1 Message refused as spam\r\n",
                ],
            ));
            let mut conn = Conn::new(client);
            let err = deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org"]),
                b"Subject: Hi\r\n\r\nHello\r\n",
            )
            .await
            .unwrap_err();
            assert_ne!(err.kind, "unconfirmed");
        });
    }

    #[test]
    fn a_message_over_the_server_limit_is_not_sent() {
        run(async {
            let (client, _server) = tokio::io::duplex(4096);
            let mut conn = Conn::new(client);
            let err = deliver(
                &mut conn,
                &all_caps(),
                "ada@example.com",
                &to(&["bob@example.org"]),
                &vec![b'a'; 1001],
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "rejected");
        });
    }

    #[test]
    fn an_address_cannot_carry_a_second_command() {
        assert!(valid_address("ada@example.com"));
        assert!(valid_address("jos\u{e9}@example.com"));
        for bad in [
            "",
            "ada",
            "ada@example.com>\r\nRCPT TO:<eve@example.net",
            "ada@example.com> SIZE=1",
            "ada @example.com",
            "<ada@example.com>",
        ] {
            assert!(!valid_address(bad), "{bad}");
        }
    }

    #[test]
    fn data_sent_before_tls_is_not_trusted() {
        run(async {
            let (client, mut server) = tokio::io::duplex(4096);
            // A go-ahead with a forged answer to the next command behind it.
            server
                .write_all(b"220 go ahead\r\n250 AUTH PLAIN\r\n")
                .await
                .unwrap();
            let mut conn = Conn::new(client);
            let reply = conn.read_reply(REPLY_TIMEOUT).await.unwrap();
            assert_eq!(reply.code, 220);
            assert_eq!(conn.into_inner().err().map(|e| e.kind), Some("tls"));
        });
    }

    #[test]
    fn an_endless_line_is_cut_off() {
        run(async {
            let (client, mut server) = tokio::io::duplex(8192);
            server.write_all(&vec![b'2'; 4000]).await.unwrap();
            let mut conn = Conn::new(client);
            let err = conn.read_reply(REPLY_TIMEOUT).await.unwrap_err();
            assert_eq!(err.kind, "server");
        });
    }
}
