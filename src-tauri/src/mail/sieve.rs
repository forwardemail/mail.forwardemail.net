//! Filters kept on the mail server, over ManageSieve (RFC 5804).
//!
//! A Sieve script on the server sorts mail as it arrives, whether or not any
//! mail app is open. ManageSieve is how a mail app reads and writes those
//! scripts: its own service beside IMAP, usually on port 4190, with the same
//! user name and password. Every call here makes a connection, does its one
//! thing and says goodbye; filters are changed rarely and nothing is kept
//! open for them.
//!
//! The connection always starts plain and is secured with STARTTLS before
//! the password is sent, which is the only way the protocol has.

use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use super::error::MailError;
use super::imap::{Auth, ImapSettings};
use super::net;
use super::scram::{self, Scram};

pub const DEFAULT_PORT: u16 = 4190;
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);
/// More than any script a person writes, and a bound on what a server can
/// make this app hold.
pub const MAX_SCRIPT: usize = 1024 * 1024;
const MAX_LINE: u64 = 16 * 1024;
const MAX_LINES: usize = 2000;
/// All one answer may add up to, its lines and literals together. Each part
/// has its own limit, but one line can chain any number of literals and an
/// answer can have MAX_LINES lines, so without this a server could make the
/// app hold gigabytes. Room for the largest script and a list of names.
const MAX_ANSWER: usize = MAX_SCRIPT + 1024 * 1024;

#[derive(Serialize, Debug, PartialEq)]
pub struct Script {
    pub name: String,
    /// The one script the server runs. There is at most one.
    pub active: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Listing {
    pub scripts: Vec<Script>,
    /// The Sieve extensions the server has ("fileinto", "imap4flags", ...).
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    /// A quoted string or a literal.
    Text(String),
    /// A bare word: OK, NO, BYE, ACTIVE.
    Word(String),
    /// What stands in brackets after OK, NO or BYE, without the brackets.
    Code(String),
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Ok,
    No,
    Bye,
}

/// One answer: the lines before the last, and the last line's verdict.
#[derive(Debug)]
struct Answer {
    lines: Vec<Vec<Token>>,
    outcome: Outcome,
    code: Option<String>,
    text: String,
}

impl Answer {
    fn refusal(&self, kind: &'static str) -> MailError {
        let code = self.code.as_deref().unwrap_or("").to_ascii_uppercase();
        let kind = match self.outcome {
            Outcome::Bye => "busy",
            _ if code.starts_with("QUOTA") => "quota",
            _ if code == "NONEXISTENT" => "missing",
            _ if code == "ENCRYPT-NEEDED" => "tls",
            _ => kind,
        };
        let words = if self.text.trim().is_empty() {
            "The server refused"
        } else {
            self.text.trim()
        };
        MailError::new(kind, words)
    }

    /// The answer when it is a yes, otherwise the refusal.
    fn ok(self, kind: &'static str) -> Result<Self, MailError> {
        match self.outcome {
            Outcome::Ok => Ok(self),
            _ => Err(self.refusal(kind)),
        }
    }
}

fn not_managesieve() -> MailError {
    MailError::new(
        "server",
        "The server sent an answer that is not ManageSieve",
    )
}

/// The words of one stretch of a line. `Err(n)` when it ends by announcing
/// `n` bytes of literal, which follow on the next line.
fn words(line: &str, out: &mut Vec<Token>) -> Result<Option<usize>, MailError> {
    let bytes = line.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b' ' => at += 1,
            b'"' => {
                let mut text = Vec::new();
                at += 1;
                loop {
                    match bytes.get(at) {
                        None => return Err(not_managesieve()),
                        Some(b'"') => break,
                        Some(b'\\') => {
                            text.push(*bytes.get(at + 1).ok_or_else(not_managesieve)?);
                            at += 2;
                        }
                        Some(b) => {
                            text.push(*b);
                            at += 1;
                        }
                    }
                }
                at += 1;
                out.push(Token::Text(String::from_utf8_lossy(&text).into_owned()));
            }
            b'(' => {
                // A code can hold a quoted string: (SASL "dj1...").
                let start = at + 1;
                let mut quoted = false;
                loop {
                    at += 1;
                    match bytes.get(at) {
                        None => return Err(not_managesieve()),
                        Some(b'\\') if quoted => at += 1,
                        Some(b'"') => quoted = !quoted,
                        Some(b')') if !quoted => break,
                        _ => {}
                    }
                }
                out.push(Token::Code(line[start..at].to_string()));
                at += 1;
            }
            b'{' => {
                let end = line[at..].find('}').ok_or_else(not_managesieve)? + at;
                if end + 1 != bytes.len() {
                    return Err(not_managesieve());
                }
                let size = line[at + 1..end]
                    .trim_end_matches('+')
                    .parse::<usize>()
                    .map_err(|_| not_managesieve())?;
                return Ok(Some(size));
            }
            _ => {
                let end = line[at..].find(' ').map_or(bytes.len(), |i| i + at);
                out.push(Token::Word(line[at..end].to_string()));
                at = end;
            }
        }
    }
    Ok(None)
}

/// A name or a short value as a quoted string.
fn quoted(value: &str) -> Result<String, MailError> {
    if value.is_empty() || value.len() > 512 || value.chars().any(|c| c.is_control()) {
        return Err(MailError::input(
            "That is not a valid name for a filter script",
        ));
    }
    Ok(format!(
        "\"{}\"",
        value.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

pub(super) struct Conn<S> {
    io: BufReader<S>,
    /// What is left of MAX_ANSWER for the answer being read.
    left: usize,
}

fn too_long() -> MailError {
    MailError::new("server", "The server sent an answer that is too long")
}

impl<S: AsyncRead + AsyncWrite + Unpin> Conn<S> {
    pub(super) fn new(stream: S) -> Self {
        Self {
            io: BufReader::new(stream),
            left: MAX_ANSWER,
        }
    }

    fn spend(&mut self, bytes: usize) -> Result<(), MailError> {
        self.left = self.left.checked_sub(bytes).ok_or_else(too_long)?;
        Ok(())
    }

    async fn read_line(&mut self) -> Result<Vec<Token>, MailError> {
        let mut tokens = Vec::new();
        loop {
            let mut raw = Vec::new();
            let read = (&mut self.io)
                .take(MAX_LINE + 1)
                .read_until(b'\n', &mut raw)
                .await?;
            if read == 0 {
                return Err(MailError::new("closed", "The server closed the connection"));
            }
            self.spend(read)?;
            if raw.last() != Some(&b'\n') {
                return Err(MailError::new(
                    "server",
                    "The server sent a line that is too long",
                ));
            }
            let line = String::from_utf8_lossy(&raw);
            let Some(size) = words(line.trim_end_matches(['\r', '\n']), &mut tokens)? else {
                return Ok(tokens);
            };
            if size > MAX_SCRIPT {
                return Err(MailError::new(
                    "server",
                    "The server sent a filter script that is too large",
                ));
            }
            // Counted before it is read, so it is never held.
            self.spend(size)?;
            let mut literal = vec![0u8; size];
            self.io.read_exact(&mut literal).await?;
            tokens.push(Token::Text(String::from_utf8_lossy(&literal).into_owned()));
            // The rest of the line follows the literal.
        }
    }

    async fn read_line_in_time(&mut self) -> Result<Vec<Token>, MailError> {
        self.left = MAX_ANSWER;
        tokio::time::timeout(REPLY_TIMEOUT, self.read_line())
            .await
            .map_err(|_| MailError::timeout("waiting for the filter service"))?
    }

    async fn read_answer(&mut self) -> Result<Answer, MailError> {
        self.left = MAX_ANSWER;
        tokio::time::timeout(REPLY_TIMEOUT, async {
            let mut lines = Vec::new();
            loop {
                let line = self.read_line().await?;
                let outcome = match line.first() {
                    Some(Token::Word(word)) => match word.to_ascii_uppercase().as_str() {
                        "OK" => Some(Outcome::Ok),
                        "NO" => Some(Outcome::No),
                        "BYE" => Some(Outcome::Bye),
                        _ => None,
                    },
                    _ => None,
                };
                if let Some(outcome) = outcome {
                    let code = line.iter().find_map(|t| match t {
                        Token::Code(code) => Some(code.clone()),
                        _ => None,
                    });
                    let text = line
                        .iter()
                        .find_map(|t| match t {
                            Token::Text(text) => Some(text.clone()),
                            _ => None,
                        })
                        .unwrap_or_default();
                    return Ok(Answer {
                        lines,
                        outcome,
                        code,
                        text,
                    });
                }
                if lines.len() >= MAX_LINES {
                    return Err(too_long());
                }
                lines.push(line);
            }
        })
        .await
        .map_err(|_| MailError::timeout("waiting for the filter service"))?
    }

    async fn write(&mut self, bytes: &[u8]) -> Result<(), MailError> {
        let io = self.io.get_mut();
        tokio::time::timeout(REPLY_TIMEOUT, async {
            io.write_all(bytes).await?;
            io.flush().await
        })
        .await
        .map_err(|_| MailError::timeout("sending to the filter service"))?
        .map_err(MailError::from)
    }

    async fn command(&mut self, line: &str) -> Result<Answer, MailError> {
        self.write(format!("{line}\r\n").as_bytes()).await?;
        self.read_answer().await
    }

    /// The stream back, to secure it. Anything the server sent after its
    /// go-ahead arrived before encryption and is not trusted.
    fn into_inner(self) -> Result<S, MailError> {
        if !self.io.buffer().is_empty() {
            return Err(MailError::new(
                "tls",
                "The server sent data before the connection was secured",
            ));
        }
        Ok(self.io.into_inner())
    }
}

/// What the server says it has, as it lists it when greeting and again once
/// the connection is secure.
#[derive(Default, Debug)]
pub(super) struct Offered {
    starttls: bool,
    sasl: Vec<String>,
    pub(super) extensions: Vec<String>,
}

impl Offered {
    fn from(answer: &Answer) -> Self {
        let mut offered = Self::default();
        for line in &answer.lines {
            let mut texts = line.iter().filter_map(|t| match t {
                Token::Text(text) => Some(text.as_str()),
                _ => None,
            });
            let name = texts.next().unwrap_or("").to_ascii_uppercase();
            let list = |value: Option<&str>| -> Vec<String> {
                value
                    .unwrap_or("")
                    .split_ascii_whitespace()
                    .map(str::to_string)
                    .collect()
            };
            match name.as_str() {
                "STARTTLS" => offered.starttls = true,
                "SASL" => {
                    offered.sasl = list(texts.next())
                        .iter()
                        .map(|m| m.to_ascii_uppercase())
                        .collect()
                }
                "SIEVE" => offered.extensions = list(texts.next()),
                _ => {}
            }
        }
        offered
    }
}

fn b64(value: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(value)
}

fn from_b64(value: &str) -> Result<String, MailError> {
    base64::engine::general_purpose::STANDARD
        .decode(value.trim())
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .ok_or_else(|| MailError::new("server", "The server's sign-in answer is not valid"))
}

async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
    offered: &Offered,
    username: &str,
    password: &str,
) -> Result<(), MailError> {
    let has = |name: &str| offered.sasl.iter().any(|m| m == name);
    if has("PLAIN") {
        let secret = b64(format!("\0{username}\0{password}").as_bytes());
        return conn
            .command(&format!("AUTHENTICATE \"PLAIN\" \"{secret}\""))
            .await?
            .ok("auth")
            .map(|_| ());
    }
    if has(scram::MECHANISM) {
        let mut scram = Scram::new(username, password)?;
        conn.write(
            format!(
                "AUTHENTICATE \"{}\" \"{}\"\r\n",
                scram::MECHANISM,
                b64(scram.first().as_bytes())
            )
            .as_bytes(),
        )
        .await?;
        // Each of the server's turns is a string on a line of its own. A
        // line that starts with OK, NO or BYE ends the exchange instead.
        let turn = |line: Vec<Token>| -> Result<String, MailError> {
            match line.as_slice() {
                [Token::Text(text)] => from_b64(text),
                [Token::Word(word), rest @ ..] if !word.eq_ignore_ascii_case("OK") => {
                    let text = rest.iter().find_map(|t| match t {
                        Token::Text(text) => Some(text.as_str()),
                        _ => None,
                    });
                    Err(MailError::new(
                        "auth",
                        text.unwrap_or("The server refused the sign-in"),
                    ))
                }
                _ => Err(not_managesieve()),
            }
        };
        let challenge = turn(conn.read_line_in_time().await?)?;
        let proof = scram.respond(&challenge)?;
        conn.write(format!("\"{}\"\r\n", b64(proof.as_bytes())).as_bytes())
            .await?;
        // The server's proof comes either with its OK, as (SASL "..."), or
        // on a line of its own that is answered with an empty string.
        let line = conn.read_line_in_time().await?;
        let with_ok = match line.as_slice() {
            [Token::Word(word), rest @ ..] if word.eq_ignore_ascii_case("OK") => {
                Some(rest.iter().find_map(|t| {
                    match t {
                        Token::Code(code) => code
                            .strip_prefix("SASL ")
                            .map(|v| v.trim().trim_matches('"').to_string()),
                        _ => None,
                    }
                }))
            }
            _ => None,
        };
        match with_ok {
            Some(shown) => {
                let shown = shown.ok_or_else(|| {
                    MailError::new("auth", "The server did not prove it knows the password")
                })?;
                scram.check(&from_b64(&shown)?)?;
            }
            None => {
                scram.check(&turn(line)?)?;
                conn.command("\"\"").await?.ok("auth")?;
            }
        }
        return Ok(());
    }
    Err(MailError::new(
        "unsupported",
        "The filter service does not offer sign-in with a password",
    ))
}

type Secure = Conn<tokio_rustls::client::TlsStream<tokio::net::TcpStream>>;

/// Connect, secure the connection and sign in. The filter service is always
/// the one on the mail server's own name: the password is never sent to any
/// other host.
async fn open(settings: &ImapSettings) -> Result<(Secure, Offered), MailError> {
    settings.validate()?;
    if settings.auth != Auth::Password {
        return Err(MailError::new(
            "unsupported",
            "Filters on the server need an account that signs in with a password",
        ));
    }
    let host = settings.host.trim();
    let stream = net::connect_plain(host, DEFAULT_PORT, settings.allow_local).await?;
    let stream = ready_for_tls(stream).await?;
    // A certificate the user chose to trust for the mail server is trusted
    // here too: it is the same host, and it must show the same certificate.
    let stream = net::upgrade(host, stream, settings.trusted_cert.as_deref()).await?;
    sign_in(stream, &settings.username, &settings.password).await
}

/// Hear the greeting and ask for TLS. The stream comes back to be secured.
pub(super) async fn ready_for_tls<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
) -> Result<S, MailError> {
    let mut plain = Conn::new(stream);
    let greeting = plain.read_answer().await?.ok("server")?;
    // The password is never sent on a connection that stayed plain.
    if !Offered::from(&greeting).starttls {
        return Err(MailError::new(
            "tls",
            "The filter service does not offer STARTTLS",
        ));
    }
    plain.command("STARTTLS").await?.ok("tls")?;
    plain.into_inner()
}

/// On the secured connection: read what the server has and sign in.
pub(super) async fn sign_in<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    username: &str,
    password: &str,
) -> Result<(Conn<S>, Offered), MailError> {
    let mut conn = Conn::new(stream);
    // What the server listed before TLS could have been tampered with. It
    // lists everything again by itself now (RFC 5804 section 2.2).
    let offered = Offered::from(&conn.read_answer().await?.ok("server")?);
    authenticate(&mut conn, &offered, username, password).await?;
    Ok((conn, offered))
}

pub(super) async fn goodbye<S: AsyncRead + AsyncWrite + Unpin>(conn: &mut Conn<S>) {
    let _ = tokio::time::timeout(Duration::from_secs(5), conn.command("LOGOUT")).await;
}

pub(super) async fn scripts<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
) -> Result<Vec<Script>, MailError> {
    let answer = conn.command("LISTSCRIPTS").await?.ok("server")?;
    Ok(answer
        .lines
        .iter()
        .filter_map(|line| match line.as_slice() {
            [Token::Text(name), rest @ ..] => Some(Script {
                name: name.clone(),
                active: rest
                    .iter()
                    .any(|t| matches!(t, Token::Word(w) if w.eq_ignore_ascii_case("ACTIVE"))),
            }),
            _ => None,
        })
        .collect())
}

pub(super) async fn get<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
    name: &str,
) -> Result<String, MailError> {
    let answer = conn
        .command(&format!("GETSCRIPT {}", quoted(name)?))
        .await?
        .ok("missing")?;
    answer
        .lines
        .first()
        .and_then(|line| match line.first() {
            Some(Token::Text(text)) => Some(text.clone()),
            _ => None,
        })
        .ok_or_else(not_managesieve)
}

/// Store a script and, when asked, make it the one that runs. A server runs
/// one script at a time, so making this one run would stop another: that is
/// refused (kind "conflict") rather than done behind the back of whatever
/// wrote the other one.
pub(super) async fn put<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
    name: &str,
    content: &str,
    activate: bool,
) -> Result<(), MailError> {
    if content.len() > MAX_SCRIPT {
        return Err(MailError::input("The filters are too large to save"));
    }
    let quoted_name = quoted(name)?;
    if activate {
        let running = scripts(conn).await?;
        if let Some(other) = running.iter().find(|s| s.active && s.name != name) {
            return Err(MailError::new(
                "conflict",
                format!(
                    "Another filter script is running on this server: {}",
                    other.name
                ),
            ));
        }
    }
    // The script goes as a literal that does not wait for a go-ahead.
    let mut bytes = format!("PUTSCRIPT {quoted_name} {{{}+}}\r\n", content.len()).into_bytes();
    bytes.extend_from_slice(content.as_bytes());
    bytes.extend_from_slice(b"\r\n");
    conn.write(&bytes).await?;
    // A refusal here is the server's own words on what is wrong in the script.
    conn.read_answer().await?.ok("input")?;
    if activate {
        conn.command(&format!("SETACTIVE {quoted_name}"))
            .await?
            .ok("input")?;
    }
    Ok(())
}

pub(super) async fn remove<S: AsyncRead + AsyncWrite + Unpin>(
    conn: &mut Conn<S>,
    name: &str,
) -> Result<(), MailError> {
    let quoted_name = quoted(name)?;
    let listed = scripts(conn).await?;
    let Some(script) = listed.iter().find(|s| s.name == name) else {
        // Already gone.
        return Ok(());
    };
    // A running script cannot be deleted; it is stopped first.
    if script.active {
        conn.command("SETACTIVE \"\"").await?.ok("server")?;
    }
    conn.command(&format!("DELETESCRIPT {quoted_name}"))
        .await?
        .ok("server")?;
    Ok(())
}

pub async fn list(settings: &ImapSettings) -> Result<Listing, MailError> {
    let (mut conn, offered) = open(settings).await?;
    let result = scripts(&mut conn).await;
    goodbye(&mut conn).await;
    Ok(Listing {
        scripts: result?,
        extensions: offered.extensions,
    })
}

pub async fn read(settings: &ImapSettings, name: &str) -> Result<String, MailError> {
    let (mut conn, _) = open(settings).await?;
    let result = get(&mut conn, name).await;
    goodbye(&mut conn).await;
    result
}

pub async fn save(
    settings: &ImapSettings,
    name: &str,
    content: &str,
    activate: bool,
) -> Result<(), MailError> {
    let (mut conn, _) = open(settings).await?;
    let result = put(&mut conn, name, content, activate).await;
    goodbye(&mut conn).await;
    result
}

pub async fn delete(settings: &ImapSettings, name: &str) -> Result<(), MailError> {
    let (mut conn, _) = open(settings).await?;
    let result = remove(&mut conn, name).await;
    goodbye(&mut conn).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::DuplexStream;

    /// A server that follows a script: it sends `greeting`, then for each
    /// reply waits until the client has sent `wait` more lines (a script
    /// sent as a literal is several) and answers. Returns what the client
    /// sent.
    async fn serve(mut io: DuplexStream, greeting: &str, replies: Vec<(usize, &str)>) -> String {
        let mut seen = Vec::new();
        io.write_all(greeting.as_bytes()).await.unwrap();
        for (wait, reply) in replies {
            let mut lines = 0;
            while lines < wait {
                let mut byte = [0u8; 1];
                if io.read_exact(&mut byte).await.is_err() {
                    return String::from_utf8_lossy(&seen).into_owned();
                }
                seen.push(byte[0]);
                if byte[0] == b'\n' {
                    lines += 1;
                }
            }
            io.write_all(reply.as_bytes()).await.unwrap();
        }
        let mut rest = Vec::new();
        let _ = tokio::time::timeout(Duration::from_millis(200), io.read_to_end(&mut rest)).await;
        seen.extend(rest);
        String::from_utf8_lossy(&seen).into_owned()
    }

    fn run<F: std::future::Future>(fut: F) -> F::Output {
        tauri::async_runtime::block_on(fut)
    }

    // Dovecot Pigeonhole's greeting, as it is after STARTTLS.
    const DOVECOT: &str = concat!(
        "\"IMPLEMENTATION\" \"Dovecot Pigeonhole\"\r\n",
        "\"SIEVE\" \"fileinto reject envelope encoded-character vacation subaddress ",
        "comparator-i;ascii-numeric relational regex imap4flags copy include variables ",
        "body enotify environment mailbox date index ihave duplicate mime foreverypart ",
        "extracttext\"\r\n",
        "\"NOTIFY\" \"mailto\"\r\n",
        "\"SASL\" \"PLAIN LOGIN\"\r\n",
        "\"VERSION\" \"1.0\"\r\n",
        "OK \"Dovecot ready.\"\r\n",
    );

    async fn answer_to(text: &str) -> Answer {
        let (client, mut server) = tokio::io::duplex(8192);
        server.write_all(text.as_bytes()).await.unwrap();
        Conn::new(client).read_answer().await.unwrap()
    }

    #[test]
    fn reads_what_the_server_offers() {
        run(async {
            let offered = Offered::from(&answer_to(DOVECOT).await);
            assert!(!offered.starttls);
            assert_eq!(offered.sasl, ["PLAIN", "LOGIN"]);
            assert!(offered.extensions.contains(&"imap4flags".to_string()));
            assert_eq!(offered.extensions.len(), 24);

            // Before STARTTLS, a server lists it and may list no way to sign in.
            let before = "\"IMPLEMENTATION\" \"Cyrus timsieved\"\r\n\"SASL\" \"\"\r\n\"SIEVE\" \"fileinto\"\r\n\"STARTTLS\"\r\nOK\r\n";
            let offered = Offered::from(&answer_to(before).await);
            assert!(offered.starttls);
            assert!(offered.sasl.is_empty());
        });
    }

    #[test]
    fn reads_quoted_strings_literals_and_codes() {
        run(async {
            let answer = answer_to(concat!(
                "\"with \\\"quotes\\\" and \\\\\" ACTIVE\r\n",
                "{11}\r\nline one\r\n2 \"after\"\r\n",
                "NO (QUOTA/MAXSIZE) {17+}\r\nScript too\r\nlarge\r\n",
            ))
            .await;
            assert_eq!(
                answer.lines,
                [
                    vec![
                        Token::Text("with \"quotes\" and \\".into()),
                        Token::Word("ACTIVE".into())
                    ],
                    vec![
                        Token::Text("line one\r\n2".into()),
                        Token::Text("after".into())
                    ],
                ]
            );
            assert_eq!(answer.outcome, Outcome::No);
            assert_eq!(answer.code.as_deref(), Some("QUOTA/MAXSIZE"));
            assert_eq!(answer.text, "Script too\r\nlarge");
            assert_eq!(answer.refusal("input").kind, "quota");
        });
    }

    #[test]
    fn a_script_larger_than_the_limit_is_not_read() {
        run(async {
            let (client, mut server) = tokio::io::duplex(8192);
            server.write_all(b"{99999999}\r\n").await.unwrap();
            let err = Conn::new(client).read_answer().await.unwrap_err();
            assert_eq!(err.kind, "server");
        });
    }

    #[test]
    fn literals_chained_on_one_line_stop_at_the_limit_for_an_answer() {
        run(async {
            let (client, mut server) = tokio::io::duplex(64 * 1024);
            let feed = tokio::spawn(async move {
                // Each literal is under the limit for one script; together
                // they would never end.
                let chunk = vec![b'x'; 512 * 1024];
                loop {
                    if server.write_all(b"{524288}\r\n").await.is_err()
                        || server.write_all(&chunk).await.is_err()
                    {
                        return;
                    }
                }
            });
            let err = Conn::new(client).read_answer().await.unwrap_err();
            assert_eq!(err.kind, "server");
            assert!(err.message.contains("too long"), "{}", err.message);
            feed.abort();
        });
    }

    #[test]
    fn many_lines_each_with_a_large_literal_stop_at_the_limit_for_an_answer() {
        run(async {
            let (client, mut server) = tokio::io::duplex(64 * 1024);
            let feed = tokio::spawn(async move {
                let chunk = vec![b'x'; 900 * 1024];
                loop {
                    if server.write_all(b"\"name\" {921600}\r\n").await.is_err()
                        || server.write_all(&chunk).await.is_err()
                        || server.write_all(b"\r\n").await.is_err()
                    {
                        return;
                    }
                }
            });
            let err = Conn::new(client).read_answer().await.unwrap_err();
            assert!(err.message.contains("too long"), "{}", err.message);
            feed.abort();
        });
    }

    #[test]
    fn signs_in_and_lists_the_scripts() {
        run(async {
            let (client, server) = tokio::io::duplex(8192);
            let script = tokio::spawn(serve(
                server,
                DOVECOT,
                vec![
                    (1, "OK \"Logged in.\"\r\n"),
                    (
                        1,
                        "\"roundcube\"\r\n\"Forward Email filters\" ACTIVE\r\n\"vacation 2025\"\r\nOK \"Listscripts completed.\"\r\n",
                    ),
                ],
            ));
            let mut conn = Conn::new(client);
            let offered = Offered::from(&conn.read_answer().await.unwrap());
            authenticate(&mut conn, &offered, "ada@example.org", "s3cret")
                .await
                .unwrap();
            let listed = scripts(&mut conn).await.unwrap();
            assert_eq!(
                listed
                    .iter()
                    .map(|s| (s.name.as_str(), s.active))
                    .collect::<Vec<_>>(),
                [
                    ("roundcube", false),
                    ("Forward Email filters", true),
                    ("vacation 2025", false)
                ]
            );
            drop(conn);
            let sent = script.await.unwrap();
            // base64 of "\0ada@example.org\0s3cret"
            assert_eq!(
                sent,
                "AUTHENTICATE \"PLAIN\" \"AGFkYUBleGFtcGxlLm9yZwBzM2NyZXQ=\"\r\nLISTSCRIPTS\r\n"
            );
        });
    }

    #[test]
    fn a_wrong_password_is_an_auth_error() {
        run(async {
            let (client, server) = tokio::io::duplex(8192);
            tokio::spawn(serve(
                server,
                DOVECOT,
                vec![(1, "NO \"Authentication failed.\"\r\n")],
            ));
            let mut conn = Conn::new(client);
            let offered = Offered::from(&conn.read_answer().await.unwrap());
            let err = authenticate(&mut conn, &offered, "ada", "wrong")
                .await
                .unwrap_err();
            assert_eq!(err.kind, "auth");
            assert_eq!(err.message, "Authentication failed.");
        });
    }

    #[test]
    fn no_way_to_send_a_password_is_not_a_wrong_password() {
        run(async {
            let offered =
                Offered::from(&answer_to("\"SASL\" \"GSSAPI OAUTHBEARER\"\r\nOK\r\n").await);
            let (client, _server) = tokio::io::duplex(64);
            let err = authenticate(&mut Conn::new(client), &offered, "ada", "s3cret")
                .await
                .unwrap_err();
            assert_eq!(err.kind, "unsupported");
        });
    }

    #[test]
    fn reads_a_script_as_the_server_stored_it() {
        run(async {
            let stored = "require [\"fileinto\"];\r\n# rule: Lists\r\nif header :contains \"List-Id\" \"rust-users\" {\r\n  fileinto \"Lists/rust-users\";\r\n}\r\n";
            let reply = format!(
                "{{{}}}\r\n{stored}\r\nOK \"Getscript completed.\"\r\n",
                stored.len()
            );
            let (client, server) = tokio::io::duplex(8192);
            let script = tokio::spawn(serve(server, "", vec![(1, reply.leak())]));
            let mut conn = Conn::new(client);
            assert_eq!(
                get(&mut conn, "Forward Email filters").await.unwrap(),
                stored
            );
            drop(conn);
            assert_eq!(
                script.await.unwrap(),
                "GETSCRIPT \"Forward Email filters\"\r\n"
            );
        });
    }

    #[test]
    fn saves_a_script_and_makes_it_the_one_that_runs() {
        run(async {
            let content = "require [\"fileinto\"];\r\nif address :is \"from\" \"zoe@example.net\" {\r\n  fileinto \"Friends\";\r\n}\r\n";
            let (client, server) = tokio::io::duplex(8192);
            let script = tokio::spawn(serve(
                server,
                "",
                vec![
                    (1, "\"Forward Email filters\" ACTIVE\r\n\"old\"\r\nOK\r\n"),
                    // The command line, the four lines of script, the line that ends it.
                    (6, "OK (WARNINGS) \"line 2: unused\"\r\n"),
                    (1, "OK \"Setactive completed.\"\r\n"),
                ],
            ));
            let mut conn = Conn::new(client);
            put(&mut conn, "Forward Email filters", content, true)
                .await
                .unwrap();
            drop(conn);
            assert_eq!(
                script.await.unwrap(),
                format!(
                    "LISTSCRIPTS\r\nPUTSCRIPT \"Forward Email filters\" {{{}+}}\r\n{content}\r\nSETACTIVE \"Forward Email filters\"\r\n",
                    content.len()
                )
            );
        });
    }

    #[test]
    fn a_script_someone_else_has_running_is_not_stopped() {
        run(async {
            let (client, server) = tokio::io::duplex(8192);
            let script = tokio::spawn(serve(
                server,
                "",
                vec![(1, "\"roundcube\" ACTIVE\r\nOK\r\n")],
            ));
            let mut conn = Conn::new(client);
            let err = put(&mut conn, "Forward Email filters", "keep;\r\n", true)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "conflict");
            assert!(err.message.ends_with(": roundcube"), "{}", err.message);
            drop(conn);
            // Nothing was written.
            assert_eq!(script.await.unwrap(), "LISTSCRIPTS\r\n");
        });
    }

    #[test]
    fn a_script_the_server_cannot_run_comes_back_with_its_reason() {
        run(async {
            let (client, server) = tokio::io::duplex(8192);
            tokio::spawn(serve(
                server,
                "",
                vec![
                    (1, "OK\r\n"),
                    (
                        3,
                        "NO \"line 1: error: require command: unknown Sieve capability `imap4flags'.\"\r\n",
                    ),
                ],
            ));
            let mut conn = Conn::new(client);
            let err = put(
                &mut conn,
                "Forward Email filters",
                "require \"imap4flags\";\r\n",
                true,
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, "input");
            assert!(err.message.contains("unknown Sieve capability"));
        });
    }

    #[test]
    fn a_running_script_is_stopped_before_it_is_deleted() {
        run(async {
            let (client, server) = tokio::io::duplex(8192);
            let script = tokio::spawn(serve(
                server,
                "",
                vec![
                    (1, "\"Forward Email filters\" ACTIVE\r\nOK\r\n"),
                    (1, "OK\r\n"),
                    (1, "OK \"Deletescript completed.\"\r\n"),
                ],
            ));
            let mut conn = Conn::new(client);
            remove(&mut conn, "Forward Email filters").await.unwrap();
            drop(conn);
            assert_eq!(
                script.await.unwrap(),
                "LISTSCRIPTS\r\nSETACTIVE \"\"\r\nDELETESCRIPT \"Forward Email filters\"\r\n"
            );
        });
    }

    #[test]
    fn a_name_cannot_carry_a_second_command() {
        assert_eq!(quoted("a\r\nDELETESCRIPT \"x\"").unwrap_err().kind, "input");
        assert_eq!(quoted("").unwrap_err().kind, "input");
        assert_eq!(
            quoted("say \"hi\" \\ bye").unwrap(),
            r#""say \"hi\" \\ bye""#
        );
    }

    #[test]
    fn data_sent_before_tls_is_not_trusted() {
        run(async {
            let (client, mut server) = tokio::io::duplex(8192);
            server
                .write_all(b"OK \"Begin TLS negotiation now.\"\r\n\"SASL\" \"PLAIN\"\r\nOK\r\n")
                .await
                .unwrap();
            let mut conn = Conn::new(client);
            conn.read_answer().await.unwrap();
            assert_eq!(conn.into_inner().err().map(|e| e.kind), Some("tls"));
        });
    }
}
