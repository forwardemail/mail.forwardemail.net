//! IMAP operations, one function per command the app needs.
//!
//! Nothing here parses a message. Headers and bodies go back to the webview
//! as bytes and the JavaScript parser the app already has reads them, so
//! there is one parser for every kind of account.

use std::collections::HashSet;
use std::fmt::Debug;
use std::sync::{Arc, Mutex as StdMutex, OnceLock, RwLock};
use std::time::Duration;

use async_imap::imap_proto::{Capability, MailboxDatum, Response, Status};
use async_imap::types::{NameAttribute, UnsolicitedResponse};
use base64::Engine;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use super::command::{self, Fetched, Opened};
use super::error::MailError;
use super::net;
use super::scram::{self, Scram};

type Stream = net::Shallow<TlsStream<TcpStream>>;
type Inner = async_imap::Session<Stream>;

/// A signed-in connection, and what it already knows about the server.
///
/// Every command used to ask the server for its capabilities again and open
/// the folder again, so a delete was SELECT, SELECT, STORE, CAPABILITY,
/// EXPUNGE. Capabilities do not change once signed in, and a UID and the
/// folder's UIDVALIDITY cannot change while the folder stays selected (RFC
/// 3501, 2.3.1.1), so both are kept for as long as the connection lives.
///
/// Opening a folder goes through `select_mailbox`, `select_counted` and
/// `examine` in this module, never `select` on the inner session, so the
/// folder kept here is the one the server has open.
pub struct Session {
    inner: Inner,
    capabilities: Option<std::collections::HashSet<String>>,
    selected: Option<Selected>,
    /// The connection was lost during a step whose failure did not fail
    /// the command (see `kept`). The command still answers, and the
    /// session is not used again.
    broken: bool,
}

/// The folder a connection has open for changes.
struct Selected {
    folder: String,
    uid_validity: Option<u32>,
    read_only: bool,
    /// See `Opened::permanent`.
    permanent: Option<Vec<String>>,
}

impl From<Inner> for Session {
    fn from(inner: Inner) -> Self {
        Session {
            inner,
            capabilities: None,
            selected: None,
            broken: false,
        }
    }
}

impl std::ops::Deref for Session {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}

impl std::ops::DerefMut for Session {
    fn deref_mut(&mut self) -> &mut Inner {
        &mut self.inner
    }
}

impl Session {
    /// See `broken`.
    pub(super) fn is_broken(&self) -> bool {
        self.broken || self.nested_too_deeply()
    }

    /// The connection was given up over an answer too deep to parse.
    pub(super) fn nested_too_deeply(&self) -> bool {
        self.inner.get_ref().too_deep()
    }

    /// The outcome of a step taken after the command's own work is done,
    /// such as finding a moved message again. Its failure does not fail the
    /// command, but a lost connection is remembered: the answer to the
    /// abandoned step may still arrive, and the next command on this
    /// connection would read it as its own.
    fn kept<T>(&mut self, result: Result<T, MailError>) -> Option<T> {
        kept_noting(&mut self.broken, result)
    }

    fn remember(&mut self, folder: &str, mailbox: &Opened) {
        self.selected = Some(Selected {
            folder: folder.to_string(),
            uid_validity: mailbox.uid_validity,
            read_only: mailbox.read_only,
            permanent: mailbox.permanent.clone(),
        });
    }

    fn selected(&self, folder: &str) -> Option<&Selected> {
        self.selected.as_ref().filter(|s| s.folder == folder)
    }
}

/// See `Session::kept`.
fn kept_noting<T>(broken: &mut bool, result: Result<T, MailError>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(err) => {
            if err.is_connection() {
                *broken = true;
            }
            None
        }
    }
}

/// The outcome of a step taken before the command's own work, that the
/// command can do without. A refusal is None; a lost connection is an error,
/// so the work is not attempted on a connection that is gone or out of step.
fn optional<T>(result: Result<T, MailError>) -> Result<Option<T>, MailError> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(err) if err.is_connection() => Err(err),
        Err(_) => Ok(None),
    }
}

/// How long one command may take. A large folder list or a big message on a
/// slow link needs most of this.
pub(super) const COMMAND_TIMEOUT: Duration = Duration::from_secs(90);
pub(super) const LOGIN_TIMEOUT: Duration = Duration::from_secs(30);
const STILL_THERE_TIMEOUT: Duration = Duration::from_secs(10);
/// The server may answer with more than this; a page never asks for more.
pub const MAX_PAGE: u32 = 250;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Security {
    /// TLS from the first byte (port 993).
    Tls,
    /// Plain connection upgraded with STARTTLS before sign-in (port 143).
    Starttls,
}

/// What signs the user in.
#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Auth {
    #[default]
    Password,
    /// An OAuth access token, in the password field (oauth.rs).
    Xoauth2,
}

// No Debug: the password must never reach a log line.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImapSettings {
    pub host: String,
    pub port: u16,
    pub security: Security,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub auth: Auth,
    /// Set only by the engine's own tests. The page cannot set it: a server
    /// on the local network is allowed through local_hosts.rs instead.
    #[serde(skip_deserializing)]
    pub allow_local: bool,
    /// The SHA-256 fingerprint of a certificate the user chose to trust for
    /// this server (and only this host and port), when the system does not
    /// trust it: a self-signed certificate on a home server, or Proton
    /// Bridge. See net::upgrade.
    #[serde(default)]
    pub trusted_cert: Option<String>,
}

impl ImapSettings {
    /// The same mailbox: one server and one username. A new password or
    /// access token for it replaces the old one.
    pub fn same_login(&self, other: &Self) -> bool {
        self.host.trim().eq_ignore_ascii_case(other.host.trim())
            && self.port == other.port
            && self.username == other.username
    }

    pub fn validate(&self) -> Result<(), MailError> {
        if !net::valid_host(self.host.trim()) {
            return Err(MailError::input("That is not a valid server name"));
        }
        if self.username.is_empty() || self.password.is_empty() {
            return Err(MailError::input("A username and password are required"));
        }
        // A line break would end the command and start another.
        if self.username.contains(['\r', '\n']) || self.password.contains(['\r', '\n']) {
            return Err(MailError::input("The username or password is not valid"));
        }
        Ok(())
    }
}

pub(super) async fn timed<T, E, F>(limit: Duration, what: &str, fut: F) -> Result<T, MailError>
where
    F: std::future::Future<Output = Result<T, E>>,
    MailError: From<E>,
{
    match tokio::time::timeout(limit, fut).await {
        Ok(result) => result.map_err(MailError::from),
        Err(_) => Err(MailError::timeout(what)),
    }
}

/// Whether a connection that is already open still answers. Used before an
/// operation that must not be repeated, so a socket that died unseen (sleep,
/// a network change) is replaced before the command is sent rather than
/// after.
pub(super) async fn still_there(session: &mut Session) -> bool {
    matches!(
        tokio::time::timeout(STILL_THERE_TIMEOUT, session.noop()).await,
        Ok(Ok(_))
    )
}

/// How long moving a message either way may take: the usual limit plus time
/// for the bytes at 64 KB/s (about 0.5 Mbit/s), so a large Sent copy on a
/// slow uplink, or a large message on a slow connection, is not cut off half
/// way. A download cut off at the usual limit was tried again from the start
/// on a new connection, and cut off again, so it could never finish.
pub(super) fn transfer_timeout(bytes: usize) -> Duration {
    COMMAND_TIMEOUT + Duration::from_secs((bytes / (64 * 1024)) as u64)
}

pub(super) async fn read_greeting<T>(client: &mut async_imap::Client<T>) -> Result<(), MailError>
where
    T: AsyncRead + AsyncWrite + Unpin + Debug + Send,
{
    let greeting = timed(
        LOGIN_TIMEOUT,
        "waiting for the server",
        client.read_response(),
    )
    .await?;
    let Some(greeting) = greeting else {
        return Err(MailError::new("closed", "The server closed the connection"));
    };
    // A server may greet with BYE: too many connections, or down for
    // maintenance. Signing in to it would only get a confusing error.
    if let Response::Data {
        status: Status::Bye,
        outcome,
    } = greeting.parsed()
    {
        let why = outcome.information.as_deref().unwrap_or("no reason given");
        return Err(MailError::new(
            "busy",
            format!("The server is not taking connections: {why}"),
        ));
    }
    Ok(())
}

/// Connect and sign in. The password is only sent over TLS: with STARTTLS the
/// upgrade has to succeed first, and a server that refuses it is an error.
pub async fn login(settings: &ImapSettings) -> Result<Session, MailError> {
    settings.validate()?;
    let host = settings.host.trim();
    let client = match settings.security {
        Security::Tls => {
            let tls = net::connect_tls(
                host,
                settings.port,
                settings.allow_local,
                settings.trusted_cert.as_deref(),
            )
            .await?;
            let mut client = async_imap::Client::new(net::Shallow::new(tls));
            read_greeting(&mut client).await?;
            client
        }
        Security::Starttls => {
            let tcp = net::connect_plain(host, settings.port, settings.allow_local).await?;
            let mut plain = async_imap::Client::new(net::Shallow::new(tcp));
            read_greeting(&mut plain).await?;
            timed(
                LOGIN_TIMEOUT,
                "securing the connection",
                plain.run_command_and_check_ok("STARTTLS", None),
            )
            .await
            .map_err(|e| {
                MailError::new(
                    "tls",
                    format!("The server did not accept STARTTLS: {}", e.message),
                )
            })?;
            let tcp = plain.into_inner().into_inner();
            let tls = net::upgrade(host, tcp, settings.trusted_cert.as_deref()).await?;
            async_imap::Client::new(net::Shallow::new(tls))
        }
    };
    sign_in(
        client,
        &settings.username,
        &settings.password,
        settings.auth,
    )
    .await
}

/// The token goes with the command itself (see `sign_in`), so all that is
/// left to say is nothing: a server that refuses a token explains why first
/// and waits for an empty answer before it says no.
struct NothingMore;

impl async_imap::Authenticator for NothingMore {
    type Response = String;

    fn process(&mut self, _challenge: &[u8]) -> Self::Response {
        String::new()
    }
}

/// The whole of AUTHENTICATE PLAIN: no other identity, the name, the password.
struct Plain(String);

impl async_imap::Authenticator for Plain {
    type Response = String;

    fn process(&mut self, _challenge: &[u8]) -> Self::Response {
        self.0.clone()
    }
}

/// SCRAM answers each message the server sends. It is shared so the result
/// can be read once the library has finished with it.
struct ScramTurns(Arc<StdMutex<Scram>>);

impl async_imap::Authenticator for ScramTurns {
    type Response = Vec<u8>;

    fn process(&mut self, challenge: &[u8]) -> Self::Response {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .turn(challenge)
    }
}

/// What the server lists before sign-in, sign-in methods as "AUTH=NAME".
async fn offered(client: &mut async_imap::Client<Stream>) -> Result<HashSet<String>, MailError> {
    // Before sign-in the library only runs a command to its end, handing
    // the lines of the answer to a channel on the way.
    let (lines, answer) = async_channel::unbounded();
    client
        .run_command_and_check_ok("CAPABILITY", Some(lines))
        .await?;
    let mut names = HashSet::new();
    while let Ok(line) = answer.try_recv() {
        let UnsolicitedResponse::Other(line) = line else {
            continue;
        };
        let Response::Capabilities(all) = line.parsed() else {
            continue;
        };
        for capability in all {
            match capability {
                Capability::Atom(name) => names.insert(name.to_ascii_uppercase()),
                Capability::Auth(name) => {
                    names.insert(format!("AUTH={}", name.to_ascii_uppercase()))
                }
                _ => false,
            };
        }
    }
    Ok(names)
}

#[derive(Debug, PartialEq)]
enum PasswordSignIn {
    Login,
    Plain,
    Scram,
}

/// How to send a password to this server.
///
/// LOGIN is what every server has and what this app has always used, so it
/// stays the first choice. It cannot be used when the server turns it off
/// (LOGINDISABLED, RFC 3501 section 6.2.3: it must then not be sent), and it
/// cannot carry letters outside ASCII, which AUTHENTICATE PLAIN can. SCRAM is
/// for a server that offers neither.
fn password_sign_in(
    offered: Option<&HashSet<String>>,
    username: &str,
    password: &str,
) -> Result<PasswordSignIn, MailError> {
    // A server that would not say is signed in to as before.
    let Some(offered) = offered else {
        return Ok(PasswordSignIn::Login);
    };
    let disabled = offered.contains("LOGINDISABLED");
    if !disabled && username.is_ascii() && password.is_ascii() {
        return Ok(PasswordSignIn::Login);
    }
    if offered.contains("AUTH=PLAIN") {
        return Ok(PasswordSignIn::Plain);
    }
    if offered.contains(&format!("AUTH={}", scram::MECHANISM)) {
        return Ok(PasswordSignIn::Scram);
    }
    if disabled {
        return Err(MailError::new(
            "unsupported",
            "The server does not offer sign-in with a password",
        ));
    }
    Ok(PasswordSignIn::Login)
}

/// Send the user name and password on a connection that is already secure.
pub(super) async fn sign_in(
    mut client: async_imap::Client<Stream>,
    username: &str,
    password: &str,
    auth: Auth,
) -> Result<Session, MailError> {
    let how = if auth == Auth::Password {
        let listed = match timed(LOGIN_TIMEOUT, "asking the server", offered(&mut client)).await {
            Ok(names) => Some(names),
            Err(err) if err.is_connection() => return Err(err),
            Err(_) => None,
        };
        password_sign_in(listed.as_ref(), username, password)?
    } else {
        PasswordSignIn::Login
    };
    let exchange = match how {
        PasswordSignIn::Scram => Some(Arc::new(StdMutex::new(Scram::new(username, password)?))),
        _ => None,
    };
    let attempt = async {
        match auth {
            Auth::Password => match how {
                PasswordSignIn::Login => client.login(username, password).await,
                PasswordSignIn::Plain => {
                    client
                        .authenticate("PLAIN", Plain(format!("\0{username}\0{password}")))
                        .await
                }
                PasswordSignIn::Scram => {
                    let turns = ScramTurns(exchange.clone().expect("made above"));
                    client.authenticate(scram::MECHANISM, turns).await
                }
            },
            Auth::Xoauth2 => {
                // Sent on the same line as the command, the way Gmail and
                // Microsoft document it. A strict server refuses XOAUTH2
                // sent in two steps.
                let token = base64::engine::general_purpose::STANDARD
                    .encode(super::oauth::xoauth2(username, password));
                client
                    .authenticate(format!("XOAUTH2 {token}"), NothingMore)
                    .await
            }
        }
    };
    match tokio::time::timeout(LOGIN_TIMEOUT, attempt).await {
        Err(_) => Err(MailError::timeout("signing in")),
        Ok(Ok(session)) => {
            // The server has to have shown that it knows the password too.
            let proven = exchange
                .as_ref()
                .is_none_or(|e| e.lock().unwrap_or_else(|e| e.into_inner()).verified());
            if !proven {
                return Err(MailError::new(
                    "auth",
                    "The server did not prove it knows the password",
                ));
            }
            Ok(Session::from(session))
        }
        Ok(Err((err, _client))) => Err(match err {
            async_imap::error::Error::No(text) | async_imap::error::Error::Bad(text) => {
                MailError::new(
                    login_refusal_kind(&text),
                    super::error::refusal(&text).message,
                )
            }
            other => other.into(),
        }),
    }
}

/// A refused sign-in is a wrong password unless the server says it is only
/// for now: down for maintenance (UNAVAILABLE, RFC 5530), too many
/// connections (Gmail's "Too many simultaneous connections", LIMIT, INUSE),
/// or throttled. Those are "busy", so the watcher and the app try again later
/// instead of treating the password as wrong. imap-proto does not parse these
/// response codes, so they arrive in the text.
fn login_refusal_kind(text: &str) -> &'static str {
    let text = text.to_ascii_uppercase();
    if text.contains("AUTHENTICATIONFAILED") || text.contains("AUTHORIZATIONFAILED") {
        return "auth";
    }
    const FOR_NOW: [&str; 7] = [
        "UNAVAILABLE",
        "[LIMIT]",
        "[INUSE]",
        "THROTTLED",
        "TOO MANY",
        "TRY AGAIN LATER",
        "TEMPORAR",
    ];
    if FOR_NOW.iter().any(|needle| text.contains(needle)) {
        "busy"
    } else {
        "auth"
    }
}

/// Folder names the server listed that are not valid modified UTF-7. Some
/// servers store a name such as "Q&A" exactly as typed. Those names are shown
/// as they came and must go back the same way, or the server would be asked
/// for "Q&-A", which it does not have.
fn verbatim_names() -> &'static RwLock<HashSet<String>> {
    static NAMES: OnceLock<RwLock<HashSet<String>>> = OnceLock::new();
    NAMES.get_or_init(|| RwLock::new(HashSet::new()))
}

fn encode_name(name: &str) -> String {
    let verbatim = verbatim_names()
        .read()
        .map(|names| names.contains(name))
        .unwrap_or(false);
    if verbatim {
        return name.to_string();
    }
    utf7_imap::encode_utf7_imap(name.to_string())
}

/// A listed name as the user should see it. A name that is not valid
/// modified UTF-7 is kept as the server sent it (RFC 3501 5.1.3 asks for
/// that to be treated as data, not refused).
fn decode_name(name: &str) -> String {
    match decode_mutf7(name) {
        Some(decoded) => decoded,
        None => {
            if let Ok(mut names) = verbatim_names().write() {
                names.insert(name.to_string());
            }
            name.to_string()
        }
    }
}

/// Modified UTF-7 (RFC 3501 5.1.3): "&-" is "&", and "&...-" holds UTF-16
/// in base64 with "," for "/" and no padding. None when the text breaks
/// those rules.
fn decode_mutf7(name: &str) -> Option<String> {
    use base64::engine::general_purpose::STANDARD_NO_PAD;
    let mut out = String::with_capacity(name.len());
    let mut rest = name;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        let end = after.find('-')?;
        let shifted = &after[..end];
        if shifted.is_empty() {
            out.push('&');
        } else {
            if !shifted
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b',')
            {
                return None;
            }
            let bytes = STANDARD_NO_PAD.decode(shifted.replace(',', "/")).ok()?;
            if bytes.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
            out.push_str(&String::from_utf16(&units).ok()?);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Some(out)
}

/// A folder name as the server means it. The parser hands a quoted name
/// back with its escapes still in (a backslash before each quote mark and
/// each backslash), and a name sent back like that names no folder.
fn unescaped(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut chars = name.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('\\', Some('\\' | '"')) => out.push(chars.next().expect("peeked")),
            _ => out.push(c),
        }
    }
    out
}

/// A flag or keyword as it may be written into a STORE command: an atom,
/// optionally starting with a backslash for a system flag.
fn valid_flag(flag: &str) -> bool {
    let name = flag.strip_prefix('\\').unwrap_or(flag);
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_graphic() && !"(){%*\"\\]".contains(c))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub path: String,
    pub delimiter: Option<String>,
    /// "sent", "trash", "drafts", "junk", "archive", "all", "flagged" or
    /// "important".
    pub special_use: Option<&'static str>,
    pub selectable: bool,
    pub total: Option<u32>,
    pub unseen: Option<u32>,
    pub uid_validity: Option<u32>,
    pub uid_next: Option<u32>,
}

/// The counts the folder list shows, asked for with the list itself.
const LIST_COUNTS: &str = "(MESSAGES UNSEEN UIDVALIDITY UIDNEXT)";

/// What a STATUS line says about one folder.
#[derive(Debug, Default, Clone, PartialEq)]
struct Reported {
    total: Option<u32>,
    unseen: Option<u32>,
    uid_validity: Option<u32>,
    uid_next: Option<u32>,
}

/// The STATUS lines of an answer, by folder name as the server wrote it.
fn reported_counts(answer: &command::Answer) -> std::collections::HashMap<String, Reported> {
    use async_imap::imap_proto::StatusAttribute;
    let mut out = std::collections::HashMap::new();
    for response in &answer.data {
        let Response::MailboxData(MailboxDatum::Status { mailbox, status }) = response.parsed()
        else {
            continue;
        };
        let mut counts = Reported::default();
        for attribute in status {
            match attribute {
                StatusAttribute::Messages(n) => counts.total = Some(*n),
                StatusAttribute::Unseen(n) => counts.unseen = Some(*n),
                StatusAttribute::UidValidity(n) => counts.uid_validity = Some(*n),
                StatusAttribute::UidNext(n) => counts.uid_next = Some(*n),
                _ => {}
            }
        }
        out.insert(unescaped(mailbox), counts);
    }
    out
}

/// The folder list, and each folder's counts.
///
/// A server with LIST-STATUS (RFC 5819) gives the counts in the answer to
/// the list. Without it they are a STATUS for every folder, one after
/// another: more than a hundred round trips on some accounts, which on a
/// slow connection was most of a minute before the folders showed.
///
/// `plain` is the account's note that the one command did not come back in
/// time. A server with a great many folders, slow to count them, has the
/// usual limit for each folder when asked one at a time and only one such
/// limit for the lot, so after a timeout the account goes back to asking
/// one at a time (the caller signs in again and calls this once more).
pub async fn folders(
    session: &mut Session,
    plain: &std::sync::atomic::AtomicBool,
) -> Result<Vec<Folder>, MailError> {
    use std::sync::atomic::Ordering::Relaxed;
    let with_counts = if !plain.load(Relaxed) && has_capability(session, "LIST-STATUS").await? {
        // A server may leave a folder's use (\Trash, \Drafts) out of a list
        // asked for this way unless that is asked for too (RFC 6154). Without
        // it Gmail's Drafts, Spam and Trash came back as ordinary folders.
        let uses = if has_capability(session, "SPECIAL-USE").await? {
            "SPECIAL-USE "
        } else {
            ""
        };
        let answer = timed(
            COMMAND_TIMEOUT,
            "listing folders",
            command::run(
                session,
                &format!("LIST \"\" \"*\" RETURN ({uses}STATUS {LIST_COUNTS})"),
            ),
        )
        .await;
        if answer.as_ref().is_err_and(|err| err.kind == "timeout") {
            plain.store(true, Relaxed);
        }
        // A server that offers this and then refuses it is asked the old way.
        optional(answer)?
    } else {
        None
    };
    let answer = match with_counts {
        Some(answer) => answer,
        None => {
            timed(
                COMMAND_TIMEOUT,
                "listing folders",
                command::run(session, "LIST \"\" \"*\""),
            )
            .await?
        }
    };
    let listed = listed_folders(&answer);
    drop(answer);

    // Counts come from STATUS, which does not change the selected folder. A
    // folder the server will not report on keeps empty counts.
    let mut out = Vec::with_capacity(listed.len());
    for (mut folder, name, counted) in listed {
        // Left out of the list's own counts, or a server without them: asked
        // on its own. A server that leaves a folder out says no here too, and
        // one that forgot it answers.
        if folder.selectable && !counted {
            let status = timed(
                COMMAND_TIMEOUT,
                "reading a folder",
                session.status(&name, LIST_COUNTS),
            )
            .await;
            match status {
                Ok(mailbox) => {
                    folder.total = Some(mailbox.exists);
                    folder.unseen = mailbox.unseen;
                    folder.uid_validity = mailbox.uid_validity;
                    folder.uid_next = mailbox.uid_next;
                }
                Err(err) if err.is_connection() => return Err(err),
                Err(_) => {}
            }
        }
        out.push(folder);
    }
    Ok(out)
}

/// The folders in the answer to LIST, each with its name as the server
/// wrote it (to ask the server about it) and whether the answer carried its
/// counts.
fn listed_folders(answer: &command::Answer) -> Vec<(Folder, String, bool)> {
    let reported = reported_counts(answer);
    let mut out = Vec::new();
    for response in &answer.data {
        let Response::MailboxData(MailboxDatum::List(name)) = response.parsed() else {
            continue;
        };
        let mut selectable = true;
        let mut special_use = None;
        for attribute in &name.name_attributes {
            match attribute {
                NameAttribute::NoSelect => selectable = false,
                NameAttribute::Sent => special_use = Some("sent"),
                NameAttribute::Trash => special_use = Some("trash"),
                NameAttribute::Drafts => special_use = Some("drafts"),
                NameAttribute::Junk => special_use = Some("junk"),
                NameAttribute::Archive => special_use = Some("archive"),
                NameAttribute::All => special_use = Some("all"),
                NameAttribute::Flagged => special_use = Some("flagged"),
                // Gmail's own, for the folder of mail it thinks matters.
                NameAttribute::Extension(text) if text.eq_ignore_ascii_case("\\Important") => {
                    special_use = Some("important")
                }
                NameAttribute::Extension(text) if text.eq_ignore_ascii_case("\\NonExistent") => {
                    selectable = false
                }
                _ => {}
            }
        }
        let raw_name = unescaped(&name.name);
        // Counts without the number of messages are not the counts asked for.
        let counts = reported
            .get(&raw_name)
            .filter(|counts| selectable && counts.total.is_some());
        out.push((
            Folder {
                path: decode_name(&raw_name),
                delimiter: name.delimiter.as_deref().map(str::to_string),
                special_use,
                selectable,
                total: counts.and_then(|c| c.total),
                unseen: counts.and_then(|c| c.unseen),
                uid_validity: counts.and_then(|c| c.uid_validity),
                uid_next: counts.and_then(|c| c.uid_next),
            },
            raw_name,
            counts.is_some(),
        ));
    }
    out
}

/// One folder's counts, as the folder list carries them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub total: u32,
    pub unseen: Option<u32>,
    pub uid_validity: Option<u32>,
    pub uid_next: Option<u32>,
}

/// One folder's counts, with one STATUS. After the inbox changed, this is
/// all the folder list needs; reading the whole list sends a STATUS for
/// every folder, which is more than a hundred on some accounts.
pub async fn status(session: &mut Session, folder: &str) -> Result<Counts, MailError> {
    let mailbox = timed(
        COMMAND_TIMEOUT,
        "reading a folder",
        session.status(encode_name(folder), LIST_COUNTS),
    )
    .await?;
    Ok(Counts {
        total: mailbox.exists,
        unseen: mailbox.unseen,
        uid_validity: mailbox.uid_validity,
        uid_next: mailbox.uid_next,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub uid: u32,
    pub flags: Vec<String>,
    pub size: Option<u32>,
    /// When the server received the message, RFC 3339.
    pub internal_date: Option<String>,
    /// The message's header block, base64. Headers may hold bytes that are
    /// not valid UTF-8, so they are not sent as text.
    pub header: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    /// How many messages the folder shows: the ones not marked \Deleted.
    pub total: u32,
    /// How many it holds that are marked \Deleted and so left out. The
    /// folder list's own count includes them.
    pub hidden: u32,
    pub uid_validity: Option<u32>,
    pub uid_next: Option<u32>,
    /// The folder's change counter when it was opened, on a server that
    /// keeps one. Text: it does not fit a JavaScript number.
    pub highest_modseq: Option<String>,
    /// Newest first.
    pub rows: Vec<Row>,
}

/// Only the headers a list row is made from (rowToRecord in
/// imap-mapping.ts). The whole header block carries DKIM, ARC and Received
/// lines that can be several kilobytes a message, which made a 250-row page
/// megabytes long. The reader fetches the full message, headers and all.
const ROW_QUERY: &str = "(UID FLAGS RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (DATE SUBJECT FROM TO CC BCC REPLY-TO MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)])";

/// A message's row. None for a message marked \Deleted: it is on its way
/// out, whether this app marked it on a server that cannot remove one
/// message alone, or another mail app did and has not tidied up yet. Other
/// mail apps hide these too.
///
/// None too for a line without the headers. A server may slip news about
/// another message into its answer, such as `* 7 FETCH (UID 42 FLAGS
/// (\Seen))` when another mail app marks it read. That became a row with no
/// sender and no subject, listed twice when 42 was on the page as well, and
/// the one row asked for when it came first.
fn row_from(fetch: &Fetched) -> Option<Row> {
    let uid = fetch.uid()?;
    let header = fetch.header()?;
    if fetch.is_deleted() {
        return None;
    }
    Some(Row {
        uid,
        flags: fetch.flags(),
        size: fetch.size(),
        internal_date: fetch.internal_date(),
        header: base64::engine::general_purpose::STANDARD.encode(header),
    })
}

/// One page of a folder, newest first. Pages count back from the newest
/// message by position, so page 1 is always the latest mail.
pub async fn rows(
    session: &mut Session,
    folder: &str,
    page: u32,
    limit: u32,
    counter: &ChangeCounter,
) -> Result<Page, MailError> {
    let limit = limit.clamp(1, MAX_PAGE);
    let page = page.max(1);
    let mailbox = select_counted(session, folder, counter).await?;
    // The positions of messages marked \Deleted. Usually none, and then
    // this is one short answer. The page is counted out over the rest, so a
    // page is full until the folder runs out: the sync reads a short page
    // as the end of the folder.
    let mut deleted = if mailbox.exists == 0 {
        Vec::new()
    } else {
        timed(
            COMMAND_TIMEOUT,
            "listing messages",
            run_search(session, &["SEARCH DELETED".to_string()]),
        )
        .await?
    };
    deleted.retain(|position| (1..=mailbox.exists).contains(position));
    deleted.sort_unstable();
    deleted.dedup();
    let hidden = deleted.len() as u32;
    let mut out = Page {
        total: mailbox.exists - hidden,
        hidden,
        uid_validity: mailbox.uid_validity,
        uid_next: mailbox.uid_next,
        highest_modseq: mailbox.highest_modseq.map(|n| n.to_string()),
        rows: Vec::new(),
    };
    let Some(set) = uid_set(&page_positions(mailbox.exists, &deleted, page, limit)) else {
        return Ok(out);
    };
    let fetches = timed(
        COMMAND_TIMEOUT,
        "listing messages",
        command::fetch(session, &format!("FETCH {set} {ROW_QUERY}")),
    )
    .await?;
    out.rows = fetches.iter().filter_map(row_from).collect();
    out.rows.sort_by(|a, b| b.uid.cmp(&a.uid));
    Ok(out)
}

/// The positions in a folder that make up one page, counting back from the
/// newest message and passing over the ones marked \Deleted. `deleted` is
/// their positions, sorted, each once and none past `exists`.
fn page_positions(exists: u32, deleted: &[u32], page: u32, limit: u32) -> Vec<u32> {
    let skip = (page.max(1) - 1).saturating_mul(limit) as usize;
    let mut marked = deleted.iter().rev().peekable();
    let mut out = Vec::new();
    let mut passed = 0usize;
    for position in (1..=exists).rev() {
        if marked.peek() == Some(&&position) {
            marked.next();
            continue;
        }
        passed += 1;
        if passed > skip {
            out.push(position);
            if out.len() == limit as usize {
                break;
            }
        }
    }
    out
}

/// A folder's name as it is written into a command.
fn mailbox_arg(folder: &str) -> Result<String, MailError> {
    let name = encode_name(folder);
    if name.contains(['\r', '\n', '\0']) {
        return Err(MailError::input("That folder name is not valid"));
    }
    Ok(quoted(&name))
}

/// SELECT or EXAMINE a folder and read what the server says about it.
/// `ask` is " (CONDSTORE)" to have the change counter reported, or nothing.
async fn open(
    session: &mut Session,
    how: &str,
    folder: &str,
    ask: &str,
) -> Result<Opened, MailError> {
    // A SELECT that fails leaves no folder open (RFC 3501, 6.3.1).
    session.selected = None;
    let command = format!("{how} {}{ask}", mailbox_arg(folder)?);
    let answer = timed(
        COMMAND_TIMEOUT,
        "opening the folder",
        command::run(session, &command),
    )
    .await?;
    let mut opened = Opened::default();
    for response in &answer.data {
        opened.note(response.parsed());
    }
    opened.note(answer.done.parsed());
    Ok(opened)
}

async fn select_mailbox(session: &mut Session, folder: &str) -> Result<Opened, MailError> {
    let mailbox = open(session, "SELECT", folder, "").await?;
    session.remember(folder, &mailbox);
    Ok(mailbox)
}

/// Whether the server counts changes to a folder (CONDSTORE, RFC 7162).
/// Asked once for an account and remembered.
#[derive(Default)]
pub struct ChangeCounter(std::sync::atomic::AtomicU8);

impl ChangeCounter {
    const YES: u8 = 1;
    const NO: u8 = 2;

    async fn kept(&self, session: &mut Session) -> Result<bool, MailError> {
        use std::sync::atomic::Ordering::Relaxed;
        match self.0.load(Relaxed) {
            Self::YES => Ok(true),
            Self::NO => Ok(false),
            _ => {
                let kept = has_capability(session, "CONDSTORE").await?;
                self.0
                    .store(if kept { Self::YES } else { Self::NO }, Relaxed);
                Ok(kept)
            }
        }
    }
}

/// Open a folder and, where the server keeps one, learn its change counter.
/// A server only has to report it once the client has asked this way.
async fn select_counted(
    session: &mut Session,
    folder: &str,
    counter: &ChangeCounter,
) -> Result<Opened, MailError> {
    if !counter.kept(session).await? {
        return select_mailbox(session, folder).await;
    }
    let mailbox = open(session, "SELECT", folder, " (CONDSTORE)").await?;
    session.remember(folder, &mailbox);
    Ok(mailbox)
}

/// What changed in a folder since its change counter read `since`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub uid_validity: Option<u32>,
    /// The counter now. Asking again with it answers only what is newer.
    pub highest_modseq: String,
    /// New messages and messages whose flags changed, newest first.
    /// Removed messages are not among them: the server does not say.
    pub uids: Vec<u32>,
}

/// The messages that are new or whose flags changed since the folder's
/// change counter read `since`. None when the server keeps no counter for
/// this folder, and the caller has to read the folder as it would anyway.
///
/// When nothing changed this is one command: opening the folder says so.
pub async fn changes(
    session: &mut Session,
    folder: &str,
    since: &str,
    counter: &ChangeCounter,
) -> Result<Option<Changes>, MailError> {
    let since: u64 = since
        .parse()
        .map_err(|_| MailError::input("That is not a change counter"))?;
    if !counter.kept(session).await? {
        return Ok(None);
    }
    let mailbox = select_counted(session, folder, counter).await?;
    let Some(highest) = mailbox.highest_modseq else {
        return Ok(None);
    };
    let mut out = Changes {
        uid_validity: mailbox.uid_validity,
        highest_modseq: highest.to_string(),
        uids: Vec::new(),
    };
    if highest <= since || mailbox.exists == 0 {
        return Ok(Some(out));
    }
    let fetches = timed(
        COMMAND_TIMEOUT,
        "reading what changed",
        command::fetch(
            session,
            &format!("UID FETCH 1:* (UID) (CHANGEDSINCE {since})"),
        ),
    )
    .await?;
    let Some(uids) = changed_uids(fetches.iter().filter_map(Fetched::uid).collect()) else {
        return Ok(None);
    };
    out.uids = uids;
    Ok(Some(out))
}

/// The changed UIDs newest first, or None when there are more than one
/// answer may carry. Cutting the list short is not an option: the counter
/// handed back with it covers every change, so the ones cut would never be
/// asked about again (another app marking a large folder read, say). The
/// caller reads the folder whole instead (RFC 7162 3.1.4.1).
fn changed_uids(mut uids: Vec<u32>) -> Option<Vec<u32>> {
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.dedup();
    (uids.len() <= MAX_SEARCH_RESULTS).then_some(uids)
}

/// How much of the mailbox's storage is used, in bytes.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub used: u64,
    pub total: u64,
}

/// The tightest storage limit among the quotas a server reported. A server
/// may report several (a user quota and a domain quota); the one closest to
/// full is the one the user will hit. Limits are in units of 1024 bytes.
///
/// A limit past any real mailbox is the server's way of saying there is none:
/// a Google Workspace account on pooled storage reports one of 7 * 2^50 KiB
/// (shown as "0 GB of 7516192768 GB"), so those are left out too.
const MAX_REAL_LIMIT_KIB: u64 = 1 << 40; // 1 PiB

fn tightest_storage(quotas: &[async_imap::types::Quota]) -> Option<Storage> {
    use async_imap::types::QuotaResourceName;
    quotas
        .iter()
        .flat_map(|quota| quota.resources.iter())
        .filter(|resource| {
            resource.name == QuotaResourceName::Storage
                && resource.limit > 0
                && resource.limit <= MAX_REAL_LIMIT_KIB
        })
        .map(|resource| Storage {
            used: resource.usage.saturating_mul(1024),
            total: resource.limit.saturating_mul(1024),
        })
        .max_by(|a, b| {
            // usage / limit compared without floating point
            (u128::from(a.used) * u128::from(b.total))
                .cmp(&(u128::from(b.used) * u128::from(a.total)))
        })
}

/// The mailbox's storage limit and how much of it is used. None when the
/// server has no quota extension or sets no storage limit on the inbox.
pub async fn storage(session: &mut Session) -> Result<Option<Storage>, MailError> {
    if !has_capability(session, "QUOTA").await? {
        return Ok(None);
    }
    let (_roots, quotas) = timed(
        COMMAND_TIMEOUT,
        "reading the storage limit",
        session.get_quota_root("INBOX"),
    )
    .await?;
    Ok(tightest_storage(&quotas))
}

/// Open a folder without the right to change it, for watching.
pub(super) async fn examine(session: &mut Session, folder: &str) -> Result<Opened, MailError> {
    // Read-only, so it is not the folder changes can be sent to.
    open(session, "EXAMINE", folder, "").await
}

/// Make sure a folder still numbers its messages the way the caller thinks.
///
/// A UID only names a message together with the folder's UIDVALIDITY. When a
/// server resets it (the folder was recreated, or the server rebuilt its
/// index), old UIDs are handed out again to other messages, and a flag
/// change, move or delete sent with an old one would hit whichever message
/// has that number now. The app sends the UIDVALIDITY its id was made with;
/// this refuses with kind "stale" when the folder's is different. `None`
/// skips the check, for callers that only just read the folder.
pub async fn check_validity(
    session: &mut Session,
    folder: &str,
    expected: Option<u32>,
) -> Result<(), MailError> {
    let Some(expected) = expected else {
        return Ok(());
    };
    let current = match session.selected(folder) {
        Some(open) => open.uid_validity,
        None => select_mailbox(session, folder).await?.uid_validity,
    };
    if validity_matches(current, expected) {
        Ok(())
    } else {
        Err(MailError::new(
            "stale",
            "The folder was reset on the server, so this message has to be found again",
        ))
    }
}

/// A server that sends no UIDVALIDITY at all cannot be checked, so it passes.
fn validity_matches(current: Option<u32>, expected: u32) -> bool {
    current.is_none_or(|current| current == expected)
}

/// Open a folder for changes, unless it is open already. For commands that
/// need the folder open but not its counts; a list reads the counts fresh.
pub(super) async fn select(session: &mut Session, folder: &str) -> Result<(), MailError> {
    if session.selected(folder).is_some() {
        return Ok(());
    }
    select_mailbox(session, folder).await.map(|_| ())
}

/// The most rows one call returns for a list of UIDs.
pub const MAX_UIDS: usize = MAX_PAGE as usize;
/// A search that matches more than this is cut to the newest.
const MAX_SEARCH_RESULTS: usize = 10_000;

/// The rows of the given messages, newest first. UIDs the folder no longer
/// has are left out.
pub async fn rows_for(
    session: &mut Session,
    folder: &str,
    uids: &[u32],
) -> Result<Page, MailError> {
    if uids.len() > MAX_UIDS {
        return Err(MailError::input("Too many messages were asked for at once"));
    }
    let mailbox = select_mailbox(session, folder).await?;
    let mut out = Page {
        total: mailbox.exists,
        hidden: 0,
        uid_validity: mailbox.uid_validity,
        uid_next: mailbox.uid_next,
        highest_modseq: None,
        rows: Vec::new(),
    };
    if uids.is_empty() {
        return Ok(out);
    }
    let set = uids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let fetches = timed(
        COMMAND_TIMEOUT,
        "listing messages",
        command::fetch(session, &format!("UID FETCH {set} {ROW_QUERY}")),
    )
    .await?;
    out.rows = fetches.iter().filter_map(row_from).collect();
    out.rows.sort_by(|a, b| b.uid.cmp(&a.uid));
    Ok(out)
}

/// Every UID in a folder, and the UIDVALIDITY they go with.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllUids {
    pub uid_validity: Option<u32>,
    pub uids: Vec<u32>,
}

/// Every message in a folder, by UID, with one UID SEARCH. Comparing
/// this with the cache finds what was deleted elsewhere; the server does not
/// report removals any other way short of QRESYNC, and reading every header
/// again to find them took minutes on a large folder.
pub async fn all_uids(session: &mut Session, folder: &str) -> Result<AllUids, MailError> {
    // Opened again for the folder's current state, not the one kept.
    let mailbox = select_mailbox(session, folder).await?;
    let mut uids: Vec<u32> = if mailbox.exists == 0 {
        Vec::new()
    } else {
        // Not the ones marked \Deleted: the lists leave them out, and a
        // message another mail app marks later has to leave the cache.
        timed(
            COMMAND_TIMEOUT,
            "listing messages",
            run_search(session, &["UID SEARCH UNDELETED".to_string()]),
        )
        .await?
    };
    uids.sort_unstable();
    Ok(AllUids {
        uid_validity: mailbox.uid_validity,
        uids,
    })
}

/// What to look for in a folder. Every field given must match.
///
/// The webview sends these fields and this module writes the IMAP command,
/// so nothing typed into a search box is ever part of a command as it is.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchQuery {
    /// Anywhere in the headers or the body.
    pub text: Option<String>,
    pub subject: Option<String>,
    pub from: Option<String>,
    /// In To or Cc.
    pub to: Option<String>,
    pub body: Option<String>,
    /// true for unread only, false for read only.
    pub unseen: Option<bool>,
    pub flagged: Option<bool>,
    /// A label, which IMAP calls a keyword.
    pub keyword: Option<String>,
    /// Received on or after this day, YYYY-MM-DD.
    pub since: Option<String>,
    /// Received before this day, YYYY-MM-DD.
    pub before: Option<String>,
    /// The exact Message-ID header.
    pub message_id: Option<String>,
    /// Has a file attached, as far as the outer content type tells.
    pub has_attachment: Option<bool>,
}

/// One word of a search command.
#[derive(Debug, PartialEq)]
enum Token {
    /// A keyword or a value this module wrote itself.
    Atom(String),
    /// Text from the search box.
    Text(String),
}

/// A string as an IMAP quoted string.
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// YYYY-MM-DD as the day-month-year form IMAP searches take.
fn search_date(value: &str) -> Result<String, MailError> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let parts: Vec<&str> = value.split('-').collect();
    let numbers: Vec<u32> = parts.iter().filter_map(|p| p.parse().ok()).collect();
    match (parts.len(), numbers.as_slice()) {
        (3, [year, month, day])
            if (1970..=9999).contains(year)
                && (1..=12).contains(month)
                && (1..=31).contains(day) =>
        {
            Ok(format!("{day}-{}-{year}", MONTHS[(*month - 1) as usize]))
        }
        _ => Err(MailError::input("That date is not valid")),
    }
}

fn search_tokens(query: &SearchQuery) -> Result<Vec<Token>, MailError> {
    let mut tokens: Vec<Token> = Vec::new();
    let atom = |tokens: &mut Vec<Token>, text: &str| tokens.push(Token::Atom(text.to_string()));
    let value = |text: &Option<String>| -> Result<Option<String>, MailError> {
        let Some(text) = text.as_deref().map(str::trim).filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        // A line break would end the command and start another.
        if text.chars().any(|c| c.is_control()) || text.len() > 1024 {
            return Err(MailError::input("That search cannot be sent to the server"));
        }
        Ok(Some(text.to_string()))
    };
    for (key, field) in [
        ("TEXT", &query.text),
        ("SUBJECT", &query.subject),
        ("FROM", &query.from),
        ("BODY", &query.body),
        ("HEADER Message-ID", &query.message_id),
    ] {
        if let Some(text) = value(field)? {
            atom(&mut tokens, key);
            tokens.push(Token::Text(text));
        }
    }
    if let Some(to) = value(&query.to)? {
        atom(&mut tokens, "OR TO");
        tokens.push(Token::Text(to.clone()));
        atom(&mut tokens, "CC");
        tokens.push(Token::Text(to));
    }
    match query.unseen {
        Some(true) => atom(&mut tokens, "UNSEEN"),
        Some(false) => atom(&mut tokens, "SEEN"),
        None => {}
    }
    match query.flagged {
        Some(true) => atom(&mut tokens, "FLAGGED"),
        Some(false) => atom(&mut tokens, "UNFLAGGED"),
        None => {}
    }
    if let Some(keyword) = query.keyword.as_deref().filter(|k| !k.is_empty()) {
        if keyword.starts_with('\\') || !valid_flag(keyword) {
            return Err(MailError::input("That label name is not valid"));
        }
        atom(&mut tokens, &format!("KEYWORD {keyword}"));
    }
    if let Some(since) = query.since.as_deref() {
        atom(&mut tokens, &format!("SINCE {}", search_date(since)?));
    }
    if let Some(before) = query.before.as_deref() {
        atom(&mut tokens, &format!("BEFORE {}", search_date(before)?));
    }
    match query.has_attachment {
        Some(true) => atom(&mut tokens, "HEADER Content-Type \"multipart/mixed\""),
        Some(false) => atom(&mut tokens, "NOT HEADER Content-Type \"multipart/mixed\""),
        None => {}
    }
    // Never a message marked \Deleted: the lists leave those out too.
    atom(&mut tokens, "UNDELETED");
    Ok(tokens)
}

/// The command as the lines it is sent in.
///
/// Plain text goes in quotes. Text that is not plain ASCII cannot: a quoted
/// string is 7-bit, and a strict server answers BAD to anything else. It is
/// sent as a literal instead, which is a byte count on one line and the
/// bytes at the start of the next, after the server says to go on.
fn search_lines(tokens: &[Token]) -> Vec<String> {
    let needs_charset = tokens
        .iter()
        .any(|t| matches!(t, Token::Text(text) if !text.is_ascii()));
    let mut lines = Vec::new();
    let mut line = String::from(if needs_charset {
        "UID SEARCH CHARSET UTF-8"
    } else {
        "UID SEARCH"
    });
    for token in tokens {
        match token {
            Token::Atom(text) => {
                line.push(' ');
                line.push_str(text);
            }
            Token::Text(text) if text.is_ascii() => {
                line.push(' ');
                line.push_str(&quoted(text));
            }
            Token::Text(text) => {
                line.push_str(&format!(" {{{}}}", text.len()));
                lines.push(std::mem::replace(&mut line, text.clone()));
            }
        }
    }
    lines.push(line);
    lines
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub uid_validity: Option<u32>,
    /// Newest first.
    pub uids: Vec<u32>,
}

/// Send a search and read its answer.
///
/// Done here and not with the library's own search: that one reads the
/// matches and ignores whether the server said OK, so a search the server
/// refused came back as "nothing found".
async fn run_search(session: &mut Session, lines: &[String]) -> Result<Vec<u32>, MailError> {
    let (first, rest) = lines.split_first().expect("a search has at least one line");
    let id = session.run_command(first).await?;
    for line in rest {
        // The server has to say "go on" before the bytes of a literal.
        loop {
            let response = command::read(session).await?;
            if matches!(response.parsed(), Response::Continue { .. }) {
                break;
            }
            if let Some(ended) = command::last_line(response.parsed(), &id) {
                // Ended before the whole search was sent: refused, or a
                // server that said OK to half a command.
                ended?;
                return Err(MailError::new("server", "The search was refused"));
            }
        }
        session.run_command_untagged(line).await?;
    }
    let mut uids = Vec::new();
    loop {
        let response = command::read(session).await?;
        if let Response::MailboxData(MailboxDatum::Search(found)) = response.parsed() {
            uids.extend(found.iter().copied());
        }
        if let Some(ended) = command::last_line(response.parsed(), &id) {
            return ended.map(|()| uids);
        }
    }
}

pub async fn search(
    session: &mut Session,
    folder: &str,
    query: &SearchQuery,
) -> Result<Found, MailError> {
    let lines = search_lines(&search_tokens(query)?);
    let mailbox = select_mailbox(session, folder).await?;
    let mut uids = match tokio::time::timeout(COMMAND_TIMEOUT, run_search(session, &lines)).await {
        Ok(found) => found?,
        Err(_) => return Err(MailError::timeout("searching the folder")),
    };
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.dedup();
    uids.truncate(MAX_SEARCH_RESULTS);
    Ok(Found {
        uid_validity: mailbox.uid_validity,
        uids,
    })
}

/// Where a message ended up after it was saved or moved.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Located {
    pub uid_validity: Option<u32>,
    pub uid: u32,
}

/// The Message-ID header of a message, from its header block.
fn message_id_of(message: &[u8]) -> Option<String> {
    let end = message
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .or_else(|| message.windows(2).position(|w| w == b"\n\n"))
        .unwrap_or(message.len());
    let header = String::from_utf8_lossy(&message[..end]);
    let mut value: Option<String> = None;
    for line in header.lines() {
        if let Some(current) = value.as_mut() {
            // A line that starts with a space continues the header above it.
            if line.starts_with([' ', '\t']) {
                current.push_str(line.trim());
                continue;
            }
            break;
        }
        if let Some((name, rest)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("message-id") {
                value = Some(rest.trim().to_string());
            }
        }
    }
    value.filter(|v| !v.is_empty() && !v.chars().any(|c| c.is_control()))
}

/// Find a message in a folder by its Message-ID. The newest one, when the
/// folder holds more than one copy. The server does not say what UID a saved
/// or moved message got in a form this library reads, so it is looked up.
async fn locate(
    session: &mut Session,
    folder: &str,
    message_id: &str,
) -> Result<Option<Located>, MailError> {
    let found = search(
        session,
        folder,
        &SearchQuery {
            message_id: Some(message_id.to_string()),
            ..SearchQuery::default()
        },
    )
    .await?;
    Ok(found.uids.first().map(|uid| Located {
        uid_validity: found.uid_validity,
        uid: *uid,
    }))
}

async fn header_of(session: &mut Session, uid: u32) -> Result<Option<Vec<u8>>, MailError> {
    let fetches = timed(
        COMMAND_TIMEOUT,
        "reading the message",
        command::fetch(session, &format!("UID FETCH {uid} (UID BODY.PEEK[HEADER])")),
    )
    .await?;
    Ok(fetches
        .iter()
        .filter(|f| f.uid() == Some(uid))
        .find_map(|f| f.header().map(<[u8]>::to_vec)))
}

/// A message's named header fields, as the server holds them.
#[derive(Serialize)]
pub struct HeaderFields {
    pub uid: u32,
    /// The fields asked for that the message has, as a header block.
    pub header: String,
}

/// The most header fields read in one go (the table view's header columns).
const MAX_HEADER_NAMES: usize = 10;

/// A header field's name as it may go into a command: a token of letters,
/// digits and the punctuation RFC 5322 allows, never a space, a parenthesis
/// or a quote, so it cannot add to the command.
fn header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'!' | b'#' | b'$' | b'&')
        })
}

/// The FETCH that reads the named fields of a UID set, or None when there is
/// nothing to ask for.
fn header_fields_command(uids: &[u32], names: &[String]) -> Option<String> {
    let names: Vec<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|name| header_name(name))
        .take(MAX_HEADER_NAMES)
        .collect();
    let set = uid_set(uids)?;
    if names.is_empty() {
        return None;
    }
    Some(format!(
        "UID FETCH {set} (UID BODY.PEEK[HEADER.FIELDS ({})])",
        names.join(" ")
    ))
}

/// The named header fields of the given messages, for the table view's
/// header columns. Only those fields are read, not the messages, and nothing
/// is marked read.
pub async fn header_fields(
    session: &mut Session,
    folder: &str,
    uids: &[u32],
    names: &[String],
) -> Result<Vec<HeaderFields>, MailError> {
    if uids.len() > MAX_UIDS {
        return Err(MailError::input("Too many messages were asked for at once"));
    }
    let Some(command) = header_fields_command(uids, names) else {
        return Ok(Vec::new());
    };
    select(session, folder).await?;
    let fetches = timed(
        COMMAND_TIMEOUT,
        "reading the messages",
        command::fetch(session, &command),
    )
    .await?;
    Ok(fetches
        .iter()
        .filter_map(|f| {
            Some(HeaderFields {
                uid: f.uid()?,
                header: String::from_utf8_lossy(f.header()?).into_owned(),
            })
        })
        .collect())
}

/// One message's row, or None when the folder no longer has that UID.
pub async fn row(session: &mut Session, folder: &str, uid: u32) -> Result<Option<Row>, MailError> {
    select(session, folder).await?;
    let fetches = timed(
        COMMAND_TIMEOUT,
        "reading the message",
        command::fetch(session, &format!("UID FETCH {uid} {ROW_QUERY}")),
    )
    .await?;
    Ok(fetches
        .iter()
        .filter(|f| f.uid() == Some(uid))
        .find_map(row_from))
}

/// The whole message as the server holds it, without marking it read.
pub async fn raw(
    session: &mut Session,
    folder: &str,
    uid: u32,
) -> Result<Option<Vec<u8>>, MailError> {
    select(session, folder).await?;
    let Some(size) = message_size(session, uid).await? else {
        return Ok(None);
    };
    raw_selected(session, uid, size).await
}

/// The size of a message in the folder that is open, so its download is given
/// time for its bytes. None when the message is gone; 0 when the server did
/// not say.
pub(super) async fn message_size(
    session: &mut Session,
    uid: u32,
) -> Result<Option<u32>, MailError> {
    let fetches = timed(
        COMMAND_TIMEOUT,
        "reading the message",
        command::fetch(session, &format!("UID FETCH {uid} (UID RFC822.SIZE)")),
    )
    .await?;
    Ok(fetches
        .iter()
        .find(|f| f.uid() == Some(uid))
        .map(|f| f.size().unwrap_or(0)))
}

/// The whole of a message of `size` bytes in the folder that is open.
pub(super) async fn raw_selected(
    session: &mut Session,
    uid: u32,
    size: u32,
) -> Result<Option<Vec<u8>>, MailError> {
    let fetches = timed(
        transfer_timeout(size as usize),
        "downloading the message",
        command::fetch(session, &format!("UID FETCH {uid} (UID BODY.PEEK[])")),
    )
    .await?;
    Ok(fetches
        .iter()
        .filter(|f| f.uid() == Some(uid))
        .find_map(|f| f.body().map(<[u8]>::to_vec)))
}

fn flag_list(flags: &[String]) -> Result<Option<String>, MailError> {
    if flags.is_empty() {
        return Ok(None);
    }
    if !flags.iter().all(|f| valid_flag(f)) {
        return Err(MailError::input("That flag or label name is not valid"));
    }
    Ok(Some(format!("({})", flags.join(" "))))
}

/// A list of UIDs as the server reads it: sorted, no repeats, runs written
/// as ranges ("3:7,9,12:14"). None when there is nothing to name.
fn uid_set(uids: &[u32]) -> Option<String> {
    let mut sorted: Vec<u32> = uids.iter().copied().filter(|uid| *uid > 0).collect();
    sorted.sort_unstable();
    sorted.dedup();
    let mut parts: Vec<String> = Vec::new();
    let mut at = 0;
    while at < sorted.len() {
        let first = sorted[at];
        let mut last = first;
        while at + 1 < sorted.len() && sorted[at + 1] == last + 1 {
            at += 1;
            last = sorted[at];
        }
        parts.push(if last == first {
            first.to_string()
        } else {
            format!("{first}:{last}")
        });
        at += 1;
    }
    (!parts.is_empty()).then(|| parts.join(","))
}

fn checked_uid_set(uids: &[u32]) -> Result<Option<String>, MailError> {
    if uids.len() > MAX_UIDS {
        return Err(MailError::input("Too many messages in one request"));
    }
    Ok(uid_set(uids))
}

/// Whether the open folder takes changes at all. A server answers a change
/// to a read-only folder with NO, but some say OK and do nothing.
fn writable(session: &Session) -> Result<(), MailError> {
    takes_changes(session.selected.as_ref())
}

fn takes_changes(open: Option<&Selected>) -> Result<(), MailError> {
    if open.is_some_and(|open| open.read_only) {
        return Err(MailError::new(
            "readonly",
            "This folder can be read but not changed",
        ));
    }
    Ok(())
}

/// Whether the open folder keeps these flags once they are set. A server
/// says OK to a flag it does not keep and holds it for this connection only
/// (RFC 3501, 7.1), so a label would look saved and be gone at the next look.
/// `list` is a flag list as `flag_list` writes it.
fn kept_here(session: &Session, list: &str) -> Result<(), MailError> {
    keeps(session.selected.as_ref(), list)
}

fn keeps(open: Option<&Selected>, list: &str) -> Result<(), MailError> {
    let Some(open) = open else {
        return Ok(());
    };
    let permanent = open.permanent.as_deref();
    for flag in list
        .trim_matches(|c| c == '(' || c == ')')
        .split_whitespace()
    {
        if command::is_kept(permanent, flag) {
            continue;
        }
        return Err(if flag.starts_with('\\') {
            MailError::new("readonly", "The server does not allow that change here")
        } else {
            MailError::new("nolabels", "The server does not keep labels in this folder")
        });
    }
    Ok(())
}

/// STORE on the folder that is already open.
async fn store_set(
    session: &mut Session,
    set: &str,
    add: &Option<String>,
    remove: &Option<String>,
) -> Result<(), MailError> {
    writable(session)?;
    if let Some(list) = add {
        kept_here(session, list)?;
    }
    for (sign, list) in [("+", add), ("-", remove)] {
        let Some(list) = list else { continue };
        timed(
            COMMAND_TIMEOUT,
            "changing the message",
            command::run(
                session,
                &format!("UID STORE {set} {sign}FLAGS.SILENT {list}"),
            ),
        )
        .await?;
    }
    Ok(())
}

pub async fn store(
    session: &mut Session,
    folder: &str,
    uid: u32,
    add: &[String],
    remove: &[String],
) -> Result<(), MailError> {
    store_many(session, folder, &[uid], add, remove).await
}

/// Change the flags of several messages in one folder with one command.
/// UIDs the folder no longer has are skipped by the server.
pub async fn store_many(
    session: &mut Session,
    folder: &str,
    uids: &[u32],
    add: &[String],
    remove: &[String],
) -> Result<(), MailError> {
    let add = flag_list(add)?;
    let remove = flag_list(remove)?;
    let Some(set) = checked_uid_set(uids)? else {
        return Ok(());
    };
    if add.is_none() && remove.is_none() {
        return Ok(());
    }
    select(session, folder).await?;
    store_set(session, &set, &add, &remove).await
}

/// Asked once per connection: capabilities do not change after sign-in.
pub(super) async fn has_capability(session: &mut Session, name: &str) -> Result<bool, MailError> {
    if session.capabilities.is_none() {
        let answer = timed(
            COMMAND_TIMEOUT,
            "asking the server",
            command::run(session, "CAPABILITY"),
        )
        .await?;
        session.capabilities = Some(
            answer
                .data
                .iter()
                .filter_map(|response| match response.parsed() {
                    Response::Capabilities(all) => Some(all),
                    _ => None,
                })
                .flatten()
                .filter_map(|c| match c {
                    Capability::Atom(name) => Some(name.to_ascii_uppercase()),
                    _ => None,
                })
                .collect(),
        );
    }
    Ok(session
        .capabilities
        .as_ref()
        .is_some_and(|known| known.contains(&name.to_ascii_uppercase())))
}

/// Remove messages that were just marked \Deleted from the open folder.
async fn expunge(session: &mut Session, uids: &[u32]) -> Result<(), MailError> {
    let Some(set) = uid_set(uids) else {
        return Ok(());
    };
    // UID EXPUNGE removes only these messages.
    if has_capability(session, "UIDPLUS").await? {
        timed(
            COMMAND_TIMEOUT,
            "deleting the message",
            command::run(session, &format!("UID EXPUNGE {set}")),
        )
        .await?;
        return Ok(());
    }
    // Without it there is only EXPUNGE, which removes every message marked
    // deleted, including ones another mail app marked and its user may still
    // want back. So it is sent only when these are the only ones marked.
    // Otherwise they stay marked, which hides them from the lists here, and
    // the server or the other app removes them.
    let marked = timed(
        COMMAND_TIMEOUT,
        "deleting the message",
        run_search(session, &["UID SEARCH DELETED".to_string()]),
    )
    .await?;
    if only_ours(&marked, uids) {
        timed(
            COMMAND_TIMEOUT,
            "deleting the message",
            command::run(session, "EXPUNGE"),
        )
        .await?;
    }
    Ok(())
}

/// Whether every message marked deleted in a folder is one of `ours`.
fn only_ours(marked: &[u32], ours: &[u32]) -> bool {
    marked.iter().all(|uid| ours.contains(uid))
}

/// Move a message, and say where it is now when that can be found out.
pub async fn move_message(
    session: &mut Session,
    folder: &str,
    uid: u32,
    destination: &str,
) -> Result<Option<Located>, MailError> {
    select(session, folder).await?;
    writable(session)?;
    // Read before the move: afterwards the message is not here to ask about.
    let message_id = header_of(session, uid)
        .await?
        .as_deref()
        .and_then(message_id_of);
    let dest = encode_name(destination);
    if has_capability(session, "MOVE").await? {
        timed(
            COMMAND_TIMEOUT,
            "moving the message",
            session.uid_mv(uid.to_string(), &dest),
        )
        .await?;
    } else {
        timed(
            COMMAND_TIMEOUT,
            "moving the message",
            session.uid_copy(uid.to_string(), &dest),
        )
        .await?;
        store(session, folder, uid, &["\\Deleted".to_string()], &[]).await?;
        expunge(session, &[uid]).await?;
    }
    // The move is done. Not finding the new copy is not a failed move.
    Ok(match message_id {
        Some(id) => {
            let found = locate(session, destination, &id).await;
            session.kept(found).flatten()
        }
        None => None,
    })
}

pub async fn delete_message(
    session: &mut Session,
    folder: &str,
    uid: u32,
) -> Result<(), MailError> {
    store(session, folder, uid, &["\\Deleted".to_string()], &[]).await?;
    expunge(session, &[uid]).await
}

/// Remove several messages from one folder for good.
pub async fn delete_many(
    session: &mut Session,
    folder: &str,
    uids: &[u32],
) -> Result<(), MailError> {
    if checked_uid_set(uids)?.is_none() {
        return Ok(());
    }
    store_many(session, folder, uids, &["\\Deleted".to_string()], &[]).await?;
    expunge(session, uids).await
}

/// One message of a batch that was moved, and where it is now when that
/// could be found out.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    /// Its UID in the folder it was moved out of.
    pub uid: u32,
    pub located: Option<Located>,
}

/// The header blocks of the messages in a UID set of the open folder.
async fn headers_of_set(
    session: &mut Session,
    set: &str,
) -> Result<Vec<(u32, Vec<u8>)>, MailError> {
    let fetches = timed(
        COMMAND_TIMEOUT,
        "reading the messages",
        command::fetch(session, &format!("UID FETCH {set} (UID BODY.PEEK[HEADER])")),
    )
    .await?;
    Ok(fetches
        .iter()
        .filter_map(|f| Some((f.uid()?, f.header()?.to_vec())))
        .collect())
}

/// Pair each moved message with its new UID. `arrived` is what the
/// destination holds from the UID it was about to hand out, in UID order.
/// Messages are matched by Message-ID; two with the same id are taken in
/// order, which is the order a server moves them in.
fn pair_moved(
    sources: &[(u32, Option<String>)],
    arrived: &[(u32, Option<String>)],
    uid_validity: Option<u32>,
) -> Vec<Moved> {
    let mut taken = vec![false; arrived.len()];
    sources
        .iter()
        .map(|(uid, id)| {
            let slot = id.as_ref().and_then(|wanted| {
                arrived
                    .iter()
                    .enumerate()
                    .position(|(at, (_, got))| !taken[at] && got.as_ref() == Some(wanted))
            });
            let located = slot.map(|at| {
                taken[at] = true;
                Located {
                    uid_validity,
                    uid: arrived[at].0,
                }
            });
            Moved { uid: *uid, located }
        })
        .collect()
}

/// Move several messages out of one folder with one command, and say where
/// each one is now when that can be found out.
///
/// The server is asked which UID the destination will hand out next, the
/// messages are moved, and whatever the destination holds from that UID on is
/// read once. That is a fixed number of commands however many messages move.
pub async fn move_many(
    session: &mut Session,
    folder: &str,
    uids: &[u32],
    destination: &str,
) -> Result<Vec<Moved>, MailError> {
    let Some(set) = checked_uid_set(uids)? else {
        return Ok(Vec::new());
    };
    select(session, folder).await?;
    writable(session)?;
    // Read before the move: afterwards the messages are not here to ask about.
    let mut sources: Vec<(u32, Option<String>)> = headers_of_set(session, &set)
        .await?
        .into_iter()
        .map(|(uid, header)| (uid, message_id_of(&header)))
        .collect();
    sources.sort_unstable_by_key(|(uid, _)| *uid);
    sources.dedup_by_key(|(uid, _)| *uid);
    let dest = encode_name(destination);
    // Not knowing this only costs the new ids, so a refusal is not an error.
    let next_uid = optional(
        timed(
            COMMAND_TIMEOUT,
            "reading a folder",
            session.status(&dest, "(UIDNEXT)"),
        )
        .await,
    )?
    .and_then(|mailbox| mailbox.uid_next);

    if has_capability(session, "MOVE").await? {
        timed(
            COMMAND_TIMEOUT,
            "moving the messages",
            session.uid_mv(&set, &dest),
        )
        .await?;
    } else {
        timed(
            COMMAND_TIMEOUT,
            "moving the messages",
            session.uid_copy(&set, &dest),
        )
        .await?;
        store_set(session, &set, &Some("(\\Deleted)".to_string()), &None).await?;
        expunge(session, uids).await?;
    }

    // The move is done. Not finding the new copies is not a failed move.
    let unknown = |sources: &[(u32, Option<String>)]| {
        sources
            .iter()
            .map(|(uid, _)| Moved {
                uid: *uid,
                located: None,
            })
            .collect::<Vec<_>>()
    };
    let Some(next_uid) = next_uid else {
        return Ok(unknown(&sources));
    };
    let opened = select_mailbox(session, destination).await;
    let Some(mailbox) = session.kept(opened) else {
        return Ok(unknown(&sources));
    };
    // "n:*" always names the last message, even one older than n.
    let found = headers_of_set(session, &format!("{next_uid}:*")).await;
    let Some(mut arrived) = session.kept(found) else {
        return Ok(unknown(&sources));
    };
    arrived.retain(|(uid, _)| *uid >= next_uid);
    arrived.sort_unstable_by_key(|(uid, _)| *uid);
    let arrived: Vec<(u32, Option<String>)> = arrived
        .into_iter()
        .map(|(uid, header)| (uid, message_id_of(&header)))
        .collect();
    Ok(pair_moved(&sources, &arrived, mailbox.uid_validity))
}

/// Send an APPEND and its message.
///
/// The library's own APPEND read exactly one line after the command and
/// gave up unless it was the go-ahead. A server may say something first
/// ("* 5 EXISTS", an alert), and is then still waiting for the message: the
/// next command's bytes were taken as part of it, and that command hung for
/// its whole time limit. A refusal (no such folder, over quota) also lost its
/// reason. Here other lines are read past, and a refusal keeps its kind.
async fn append_literal(
    session: &mut Session,
    line: &str,
    message: &[u8],
) -> Result<(), MailError> {
    use tokio::io::AsyncWriteExt;
    let id = session.run_command(line).await?;
    loop {
        let response = command::read(session).await?;
        if matches!(response.parsed(), Response::Continue { .. }) {
            break;
        }
        if let Some(ended) = command::last_line(response.parsed(), &id) {
            ended?;
            return Err(MailError::new(
                "server",
                "The server ended the save before the message was sent",
            ));
        }
    }
    // The command line went out flushed, so the message follows it on the
    // connection itself.
    let lost = |e: std::io::Error| MailError::new("network", e.to_string());
    let stream = session.get_mut();
    stream.write_all(message).await.map_err(lost)?;
    stream.write_all(b"\r\n").await.map_err(lost)?;
    stream.flush().await.map_err(lost)?;
    loop {
        let response = command::read(session).await?;
        if let Some(ended) = command::last_line(response.parsed(), &id) {
            return ended;
        }
    }
}

/// Milliseconds since 1970 as an IMAP date-time in UTC ("01-Feb-2024
/// 09:05:00 +0000", the day always two characters as its grammar asks), for the date a saved message was received. None for a
/// time outside what IMAP writes (before 1970, after 9999).
pub(super) fn internal_date(ms: i64) -> Option<String> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let when = time::OffsetDateTime::from_unix_timestamp(ms.div_euclid(1000)).ok()?;
    if !(1970..=9999).contains(&when.year()) {
        return None;
    }
    Some(format!(
        "\"{:02}-{}-{} {:02}:{:02}:{:02} +0000\"",
        when.day(),
        MONTHS[u8::from(when.month()) as usize - 1],
        when.year(),
        when.hour(),
        when.minute(),
        when.second()
    ))
}

pub async fn append(
    session: &mut Session,
    folder: &str,
    flags: &[String],
    message: &[u8],
) -> Result<Option<Located>, MailError> {
    append_dated(session, folder, flags, None, message).await
}

/// APPEND with the date the message was received (its INTERNALDATE), as an
/// import keeps it: without one the server stamps the time of the import.
pub async fn append_dated(
    session: &mut Session,
    folder: &str,
    flags: &[String],
    received: Option<i64>,
    message: &[u8],
) -> Result<Option<Located>, MailError> {
    let flags = flag_list(flags)?;
    let line = format!(
        "APPEND {}{}{} {{{}}}",
        mailbox_arg(folder)?,
        flags.map(|f| format!(" {f}")).unwrap_or_default(),
        received
            .and_then(internal_date)
            .map(|d| format!(" {d}"))
            .unwrap_or_default(),
        message.len()
    );
    timed(
        transfer_timeout(message.len()),
        "saving the message",
        append_literal(session, &line, message),
    )
    .await?;
    // Saved. Not finding it again is not a failed save.
    Ok(match message_id_of(message) {
        Some(id) => {
            let found = locate(session, folder, &id).await;
            session.kept(found).flatten()
        }
        None => None,
    })
}

/// Whether the server lists a folder with exactly this name. Used to learn
/// whether a folder change whose answer was lost was made.
pub async fn folder_listed(session: &mut Session, path: &str) -> Result<bool, MailError> {
    let wanted = encode_name(path);
    let answer = timed(
        COMMAND_TIMEOUT,
        "listing folders",
        command::run(session, &format!("LIST \"\" {}", mailbox_arg(path)?)),
    )
    .await?;
    // A name with * or % in it is a pattern to LIST, so only an exact
    // match counts.
    Ok(answer.data.iter().any(|line| {
        matches!(line.parsed(), Response::MailboxData(MailboxDatum::List(name))
            if unescaped(&name.name) == wanted)
    }))
}

pub async fn create_folder(session: &mut Session, path: &str) -> Result<(), MailError> {
    timed(
        COMMAND_TIMEOUT,
        "creating the folder",
        session.create(encode_name(path)),
    )
    .await?;
    // Thunderbird and others only show folders the account is subscribed
    // to, so a new folder is subscribed as they do it. A server that keeps
    // no subscriptions says no, and nothing is lost.
    let subscribed = timed(
        COMMAND_TIMEOUT,
        "subscribing to the folder",
        session.subscribe(encode_name(path)),
    )
    .await;
    session.kept(subscribed);
    Ok(())
}

pub async fn rename_folder(session: &mut Session, from: &str, to: &str) -> Result<(), MailError> {
    session.selected = None;
    timed(
        COMMAND_TIMEOUT,
        "renaming the folder",
        session.rename(encode_name(from), encode_name(to)),
    )
    .await?;
    // A rename does not move the subscription (RFC 3501 section 6.3.5).
    let subscribed = timed(
        COMMAND_TIMEOUT,
        "subscribing to the folder",
        session.subscribe(encode_name(to)),
    )
    .await;
    if session.kept(subscribed).is_none() && session.is_broken() {
        return Ok(());
    }
    let unsubscribed = timed(
        COMMAND_TIMEOUT,
        "unsubscribing from the folder",
        session.unsubscribe(encode_name(from)),
    )
    .await;
    session.kept(unsubscribed);
    Ok(())
}

pub async fn delete_folder(session: &mut Session, path: &str) -> Result<(), MailError> {
    // A selected folder cannot be deleted on some servers.
    optional(examine(session, "INBOX").await)?;
    timed(
        COMMAND_TIMEOUT,
        "deleting the folder",
        session.delete(encode_name(path)),
    )
    .await?;
    // Or other apps go on listing a folder that is not there.
    let unsubscribed = timed(
        COMMAND_TIMEOUT,
        "unsubscribing from the folder",
        session.unsubscribe(encode_name(path)),
    )
    .await;
    session.kept(unsubscribed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_cannot_turn_off_the_local_network_block() {
        let settings: ImapSettings = serde_json::from_str(
            r#"{"host":"nas.home.arpa","port":993,"security":"tls","username":"me",
                "password":"pw","allowLocal":true,"allow_local":true}"#,
        )
        .unwrap();
        assert!(!settings.allow_local);
    }

    #[tokio::test]
    async fn a_folder_list_with_counts_needs_no_question_for_each_folder() {
        let answer = command::Answer::from_lines(
            b"* LIST (\\HasNoChildren) \"/\" INBOX\r\n\
              * STATUS INBOX (MESSAGES 17 UNSEEN 2 UIDVALIDITY 9 UIDNEXT 40)\r\n\
              * LIST (\\HasNoChildren \\Sent) \"/\" \"Sent Mail\"\r\n\
              * STATUS \"Sent Mail\" (MESSAGES 3 UNSEEN 0 UIDVALIDITY 5 UIDNEXT 4)\r\n\
              * LIST (\\Noselect \\HasChildren) \"/\" Lists\r\n\
              * LIST (\\HasNoChildren) \"/\" \"Say \\\"hi\\\"\"\r\n\
              * STATUS \"Say \\\"hi\\\"\" (MESSAGES 1 UNSEEN 1 UIDVALIDITY 2 UIDNEXT 2)\r\n\
              * LIST (\\HasNoChildren) \"/\" Shared\r\n\
              * LIST (\\HasNoChildren) \"/\" Odd\r\n\
              * STATUS Odd (UIDNEXT 8)\r\n\
              A1 OK done\r\n",
        )
        .await;
        let folders = listed_folders(&answer);
        let named = |path: &str| {
            folders
                .iter()
                .find(|(folder, _, _)| folder.path == path)
                .unwrap_or_else(|| panic!("{path} is listed"))
        };

        let (inbox, _, counted) = named("INBOX");
        assert!(counted);
        assert_eq!(
            (
                inbox.total,
                inbox.unseen,
                inbox.uid_validity,
                inbox.uid_next
            ),
            (Some(17), Some(2), Some(9), Some(40))
        );

        let (sent, name, counted) = named("Sent Mail");
        assert!(counted);
        assert_eq!(name, "Sent Mail");
        assert_eq!(sent.special_use, Some("sent"));
        assert_eq!(sent.total, Some(3));

        // A name with quote marks in it is matched to its own counts.
        let (quoted, name, counted) = named("Say \"hi\"");
        assert!(counted);
        assert_eq!(name, "Say \"hi\"");
        assert_eq!(quoted.unseen, Some(1));

        // Not a folder that holds mail: no counts, and none to ask for.
        let (parent, _, counted) = named("Lists");
        assert!(!parent.selectable && !counted);
        assert_eq!(parent.total, None);

        // Left out by the server, or answered without the number of
        // messages: still to be asked about on its own.
        for path in ["Shared", "Odd"] {
            let (folder, _, counted) = named(path);
            assert!(folder.selectable && !counted, "{path}");
            assert_eq!(folder.total, None, "{path}");
        }
    }

    #[tokio::test]
    async fn the_folders_gmail_keeps_under_its_own_name_are_told_by_their_use() {
        let answer = command::Answer::from_lines(
            b"* LIST (\\HasNoChildren) \"/\" INBOX\r\n\
              * LIST (\\HasChildren \\Noselect) \"/\" \"[Gmail]\"\r\n\
              * LIST (\\All \\HasNoChildren) \"/\" \"[Gmail]/All Mail\"\r\n\
              * LIST (\\Drafts \\HasNoChildren) \"/\" \"[Gmail]/Drafts\"\r\n\
              * LIST (\\HasNoChildren \\Important) \"/\" \"[Gmail]/Important\"\r\n\
              * LIST (\\HasNoChildren \\Sent) \"/\" \"[Gmail]/Sent Mail\"\r\n\
              * LIST (\\HasNoChildren \\Junk) \"/\" \"[Gmail]/Spam\"\r\n\
              * LIST (\\Flagged \\HasNoChildren) \"/\" \"[Gmail]/Starred\"\r\n\
              * LIST (\\HasNoChildren \\Trash) \"/\" \"[Gmail]/Trash\"\r\n\
              A1 OK done\r\n",
        )
        .await;
        let uses: Vec<_> = listed_folders(&answer)
            .into_iter()
            .map(|(folder, _, _)| (folder.path, folder.selectable, folder.special_use))
            .collect();
        let expected = [
            ("INBOX", true, None),
            ("[Gmail]", false, None),
            ("[Gmail]/All Mail", true, Some("all")),
            ("[Gmail]/Drafts", true, Some("drafts")),
            ("[Gmail]/Important", true, Some("important")),
            ("[Gmail]/Sent Mail", true, Some("sent")),
            ("[Gmail]/Spam", true, Some("junk")),
            ("[Gmail]/Starred", true, Some("flagged")),
            ("[Gmail]/Trash", true, Some("trash")),
        ]
        .map(|(path, selectable, used)| (path.to_string(), selectable, used));
        assert_eq!(uses, expected);
    }

    #[tokio::test]
    async fn a_plain_folder_list_leaves_every_folder_to_be_asked_about() {
        let answer = command::Answer::from_lines(
            b"* LIST (\\HasNoChildren) \"/\" INBOX\r\n\
              * LIST (\\HasNoChildren \\Trash) \"/\" Trash\r\n\
              A1 OK done\r\n",
        )
        .await;
        let folders = listed_folders(&answer);
        assert_eq!(folders.len(), 2);
        assert!(folders
            .iter()
            .all(|(folder, _, counted)| !counted && folder.selectable && folder.total.is_none()));
        assert_eq!(folders[1].0.special_use, Some("trash"));
    }

    #[test]
    fn an_old_uid_validity_does_not_pass() {
        assert!(validity_matches(Some(7), 7));
        assert!(!validity_matches(Some(8), 7));
        // Nothing to compare with: the server never said.
        assert!(validity_matches(None, 7));
    }

    #[tokio::test]
    async fn news_about_a_message_in_an_answer_is_not_a_row() {
        let answer = [
            Fetched::from_line(
                b"* 7 FETCH (UID 42 FLAGS (\\Seen) MODSEQ (91))\r\n",
            )
            .await,
            Fetched::from_line(
                b"* 7 FETCH (UID 42 FLAGS () RFC822.SIZE 120 BODY[HEADER.FIELDS (SUBJECT)] {19}\r\nSubject: Lunch?\r\n\r\n)\r\n",
            )
            .await,
            Fetched::from_line(
                b"* 8 FETCH (UID 43 FLAGS () RFC822.SIZE 80 BODY[HEADER.FIELDS (SUBJECT)] {18}\r\nSubject: Hello\r\n\r\n)\r\n",
            )
            .await,
        ];
        let rows: Vec<Row> = answer.iter().filter_map(row_from).collect();
        assert_eq!(rows.iter().map(|r| r.uid).collect::<Vec<_>>(), [42, 43]);
        let header = base64::engine::general_purpose::STANDARD
            .decode(&rows[0].header)
            .unwrap();
        assert_eq!(header, b"Subject: Lunch?\r\n\r\n");
        // The one row asked for, with the news first.
        assert_eq!(answer.iter().find_map(row_from).unwrap().uid, 42);
        assert_eq!(answer.iter().find_map(row_from).unwrap().size, Some(120));
    }

    #[test]
    fn header_fields_are_asked_for_by_name_and_a_name_cannot_add_to_the_command() {
        let names = |list: &[&str]| list.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert_eq!(
            header_fields_command(&[7, 8, 9, 12], &names(&["X-Mailer", "List-Id"])).as_deref(),
            Some("UID FETCH 7:9,12 (UID BODY.PEEK[HEADER.FIELDS (X-Mailer List-Id)])")
        );
        // What is not a field name is left out: nothing closes the list or
        // starts another command.
        assert_eq!(
            header_fields_command(
                &[7],
                &names(&["X-Ok", "X) BODY[]", "a\r\nA1 DELETE INBOX", "\"q\"", ""])
            )
            .as_deref(),
            Some("UID FETCH 7 (UID BODY.PEEK[HEADER.FIELDS (X-Ok)])")
        );
        assert_eq!(header_fields_command(&[7], &names(&["bad name"])), None);
        assert_eq!(header_fields_command(&[], &names(&["X-Ok"])), None);
        // No more than ten at once.
        let many: Vec<String> = (0..30).map(|n| format!("X-{n}")).collect();
        let command = header_fields_command(&[1], &many).unwrap();
        assert_eq!(command.matches("X-").count(), MAX_HEADER_NAMES);
    }

    #[test]
    fn a_large_transfer_gets_time_for_its_bytes() {
        assert_eq!(transfer_timeout(0), COMMAND_TIMEOUT);
        assert_eq!(
            transfer_timeout(20 * 1024 * 1024),
            COMMAND_TIMEOUT + Duration::from_secs(320)
        );
    }

    #[test]
    fn a_refused_sign_in_is_a_wrong_password_unless_the_server_says_for_now() {
        let info = |text: &str| format!("code: None, info: Some({text:?})");
        for wrong in [
            info("[AUTHENTICATIONFAILED] Invalid credentials (Failure)"),
            info("LOGIN failed."),
            info("Authentication failed"),
            "code: None, info: None".to_string(),
        ] {
            assert_eq!(login_refusal_kind(&wrong), "auth", "{wrong}");
        }
        for for_now in [
            info("[UNAVAILABLE] Server is down for maintenance"),
            info("[ALERT] Too many simultaneous connections. (Failure)"),
            info("[LIMIT] Maximum number of connections reached"),
            info("[INUSE] Mailbox in use"),
            info("[THROTTLED] Request rate exceeded"),
            info("Temporary authentication failure"),
        ] {
            assert_eq!(login_refusal_kind(&for_now), "busy", "{for_now}");
        }
        // A server that says both means the password.
        assert_eq!(
            login_refusal_kind(&info(
                "[AUTHENTICATIONFAILED] Temporary lockout lifted, try again"
            )),
            "auth"
        );
    }

    fn quota(root: &str, resources: &[(&str, u64, u64)]) -> async_imap::types::Quota {
        use async_imap::types::{QuotaResource, QuotaResourceName};
        async_imap::types::Quota {
            root_name: root.to_string(),
            resources: resources
                .iter()
                .map(|(name, usage, limit)| QuotaResource {
                    name: match *name {
                        "STORAGE" => QuotaResourceName::Storage,
                        "MESSAGE" => QuotaResourceName::Message,
                        other => QuotaResourceName::Atom(other.to_string()),
                    },
                    usage: *usage,
                    limit: *limit,
                })
                .collect(),
        }
    }

    #[test]
    fn reads_storage_in_bytes_and_ignores_the_message_count() {
        // The server counts in units of 1024 bytes.
        let quotas = [quota(
            "User quota",
            &[("MESSAGE", 812, 100_000), ("STORAGE", 2_048, 10_240)],
        )];
        assert_eq!(
            tightest_storage(&quotas),
            Some(Storage {
                used: 2_048 * 1024,
                total: 10_240 * 1024
            })
        );
    }

    #[test]
    fn reports_the_limit_closest_to_full_when_there_are_several() {
        let quotas = [
            quota("user", &[("STORAGE", 900, 1_000)]),
            quota("domain", &[("STORAGE", 5_000, 100_000)]),
        ];
        assert_eq!(tightest_storage(&quotas).unwrap().total, 1_000 * 1024);
    }

    #[test]
    fn writes_the_received_date_as_imap_does() {
        assert_eq!(
            internal_date(1_706_778_300_000).as_deref(),
            Some("\"01-Feb-2024 09:05:00 +0000\"")
        );
        assert_eq!(internal_date(-1_000), None);
    }

    #[test]
    fn no_storage_limit_is_no_answer() {
        assert_eq!(tightest_storage(&[]), None);
        assert_eq!(
            tightest_storage(&[quota("user", &[("MESSAGE", 3, 10)])]),
            None
        );
        // A limit of zero is "not limited", not "full".
        assert_eq!(
            tightest_storage(&[quota("user", &[("STORAGE", 3, 0)])]),
            None
        );
        // Nor is one no mailbox could have (Google Workspace, pooled storage).
        assert_eq!(
            tightest_storage(&[quota("", &[("STORAGE", 0, 7 << 50)])]),
            None
        );
        // A real one beside it still counts.
        assert_eq!(
            tightest_storage(&[
                quota("", &[("STORAGE", 0, 7 << 50)]),
                quota("user", &[("STORAGE", 10, 15 * 1024 * 1024)]),
            ])
            .unwrap()
            .total,
            15 * 1024 * 1024 * 1024
        );
    }

    #[test]
    fn writes_a_uid_list_as_sorted_ranges() {
        assert_eq!(uid_set(&[7]).as_deref(), Some("7"));
        assert_eq!(
            uid_set(&[12, 3, 5, 4, 14, 13, 9, 4]).as_deref(),
            Some("3:5,9,12:14")
        );
        // 0 is not a UID, and a server refuses a set that names it.
        assert_eq!(uid_set(&[0, 2]).as_deref(), Some("2"));
        assert_eq!(uid_set(&[]), None);
        assert_eq!(uid_set(&[0]), None);
    }

    #[test]
    fn refuses_more_messages_than_one_request_may_name() {
        let many: Vec<u32> = (1..=(MAX_UIDS as u32 + 1)).collect();
        assert!(checked_uid_set(&many).is_err());
        assert!(checked_uid_set(&many[..MAX_UIDS]).unwrap().is_some());
    }

    fn id(text: &str) -> Option<String> {
        Some(text.to_string())
    }

    fn new_uids(moved: &[Moved]) -> Vec<(u32, Option<u32>)> {
        moved
            .iter()
            .map(|m| (m.uid, m.located.as_ref().map(|l| l.uid)))
            .collect()
    }

    #[test]
    fn pairs_moved_messages_with_their_new_uids_by_message_id() {
        let sources = [(4, id("<a@x>")), (9, id("<b@x>")), (11, id("<c@x>"))];
        // The server need not keep the order, and someone else's mail can
        // land in the folder in the same moment.
        let arrived = [
            (40, id("<c@x>")),
            (41, id("<other@y>")),
            (42, id("<a@x>")),
            (43, id("<b@x>")),
        ];
        let moved = pair_moved(&sources, &arrived, Some(7));
        assert_eq!(
            new_uids(&moved),
            vec![(4, Some(42)), (9, Some(43)), (11, Some(40))]
        );
        assert!(moved
            .iter()
            .all(|m| m.located.as_ref().unwrap().uid_validity == Some(7)));
    }

    #[test]
    fn two_copies_of_one_message_each_get_their_own_new_uid() {
        let sources = [(4, id("<dup@x>")), (5, id("<dup@x>"))];
        let arrived = [(40, id("<dup@x>")), (41, id("<dup@x>"))];
        assert_eq!(
            new_uids(&pair_moved(&sources, &arrived, Some(1))),
            vec![(4, Some(40)), (5, Some(41))]
        );
    }

    #[test]
    fn a_moved_message_that_cannot_be_matched_is_reported_without_a_place() {
        let sources = [(4, None), (5, id("<gone@x>")), (6, id("<here@x>"))];
        // One with no Message-ID arrived too: it must not be handed to anyone.
        let arrived = [(40, None), (41, id("<here@x>"))];
        assert_eq!(
            new_uids(&pair_moved(&sources, &arrived, Some(1))),
            vec![(4, None), (5, None), (6, Some(41))]
        );
    }

    fn query(build: impl FnOnce(&mut SearchQuery)) -> Result<Vec<String>, MailError> {
        let mut q = SearchQuery::default();
        build(&mut q);
        Ok(search_lines(&search_tokens(&q)?))
    }

    fn one_line(build: impl FnOnce(&mut SearchQuery)) -> String {
        let lines = query(build).unwrap();
        assert_eq!(lines.len(), 1, "{lines:?}");
        lines.into_iter().next().unwrap()
    }

    #[test]
    fn a_search_is_written_from_its_fields() {
        assert_eq!(one_line(|_| {}), "UID SEARCH UNDELETED");
        assert_eq!(
            one_line(|q| q.unseen = Some(true)),
            "UID SEARCH UNSEEN UNDELETED"
        );
        assert_eq!(
            one_line(|q| {
                q.text = Some("quarterly report".into());
                q.from = Some("ada@example.com".into());
                q.unseen = Some(true);
                q.since = Some("2026-03-09".into());
            }),
            "UID SEARCH TEXT \"quarterly report\" FROM \"ada@example.com\" UNSEEN SINCE 9-Mar-2026 UNDELETED"
        );
        assert_eq!(
            one_line(|q| q.to = Some("bob".into())),
            "UID SEARCH OR TO \"bob\" CC \"bob\" UNDELETED"
        );
        assert_eq!(
            one_line(|q| q.has_attachment = Some(true)),
            "UID SEARCH HEADER Content-Type \"multipart/mixed\" UNDELETED"
        );
    }

    #[test]
    fn search_text_cannot_add_to_the_command() {
        // A quote and a backslash stay inside the string.
        assert_eq!(
            one_line(|q| q.subject = Some(r#"say "hi" \ bye"#.into())),
            r#"UID SEARCH SUBJECT "say \"hi\" \\ bye" UNDELETED"#
        );
        // A line break would start a second command.
        assert_eq!(
            query(|q| q.text = Some("x\r\nA1 DELETE INBOX".into()))
                .unwrap_err()
                .kind,
            "input"
        );
        assert_eq!(
            query(|q| q.keyword = Some("work) DELETED (".into()))
                .unwrap_err()
                .kind,
            "input"
        );
        assert_eq!(
            query(|q| q.since = Some("2026-13-01".into()))
                .unwrap_err()
                .kind,
            "input"
        );
        assert_eq!(
            query(|q| q.since = Some("1 OR ALL".into()))
                .unwrap_err()
                .kind,
            "input"
        );
    }

    // A quoted string is 7-bit. A strict server answers BAD to one that is
    // not, so other scripts go as literals: a byte count, then the bytes.
    #[test]
    fn a_search_in_another_script_is_sent_as_a_literal() {
        assert_eq!(
            query(|q| q.text = Some("réunion".into())).unwrap(),
            vec!["UID SEARCH CHARSET UTF-8 TEXT {8}", "réunion UNDELETED"]
        );
        // The count is bytes, not letters, and plain text stays quoted.
        assert_eq!(
            query(|q| {
                q.subject = Some("東京".into());
                q.from = Some("zoe".into());
                q.to = Some("renée".into());
                q.unseen = Some(true);
            })
            .unwrap(),
            vec![
                "UID SEARCH CHARSET UTF-8 SUBJECT {6}",
                "東京 FROM \"zoe\" OR TO {6}",
                "renée CC {6}",
                "renée UNSEEN UNDELETED",
            ]
        );
    }

    #[test]
    fn reads_the_message_id_out_of_a_header_block() {
        let message = b"From: ada@example.com\r\nMessage-ID:\r\n <n1@example.com>\r\nSubject: x\r\n\r\nMessage-ID: <body@example.com>\r\n";
        assert_eq!(message_id_of(message).as_deref(), Some("<n1@example.com>"));
        assert_eq!(
            message_id_of(b"message-id: <lower@example.com>\nTo: x\n\nbody").as_deref(),
            Some("<lower@example.com>")
        );
        assert_eq!(message_id_of(b"Subject: none\r\n\r\nbody"), None);
    }

    #[test]
    fn a_quoted_folder_name_is_read_without_its_escapes() {
        // As the parser hands them over, for folders named: Q&A "drafts",
        // DOMAIN\\ada, and one with nothing to unescape.
        assert_eq!(unescaped(r#"Q&-A \"drafts\""#), r#"Q&-A "drafts""#);
        assert_eq!(unescaped(r"DOMAIN\\ada"), r"DOMAIN\ada");
        assert_eq!(unescaped("Sent Items"), "Sent Items");
        // A lone backslash can only have come in a literal, as it is.
        assert_eq!(unescaped(r"a\b"), r"a\b");
        // Read and written back, it is the name the server sent.
        assert_eq!(quoted(&unescaped(r#"a\"b\\c"#)), r#""a\"b\\c""#);
    }

    fn offers(names: &[&str]) -> HashSet<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn a_password_is_sent_the_way_the_server_allows() {
        use PasswordSignIn::*;
        let how = |names: &[&str], user: &str, pass: &str| {
            password_sign_in(Some(&offers(names)), user, pass)
        };
        // Dovecot's usual list after TLS.
        let dovecot = ["IMAP4REV1", "SASL-IR", "IDLE", "AUTH=PLAIN", "AUTH=LOGIN"];
        assert_eq!(how(&dovecot, "ada@example.org", "s3cret").unwrap(), Login);
        // LOGIN cannot carry these letters; PLAIN can.
        assert_eq!(how(&dovecot, "ada@example.org", "pässwörd").unwrap(), Plain);
        assert_eq!(how(&dovecot, "jörg@example.org", "s3cret").unwrap(), Plain);
        // LOGIN turned off: it must not be sent at all.
        let no_login = ["IMAP4REV1", "LOGINDISABLED", "AUTH=PLAIN"];
        assert_eq!(how(&no_login, "ada", "s3cret").unwrap(), Plain);
        let scram_only = ["IMAP4REV1", "LOGINDISABLED", "AUTH=SCRAM-SHA-256"];
        assert_eq!(how(&scram_only, "ada", "s3cret").unwrap(), Scram);
        // Nothing this app can do, and no password is sent to find that out.
        let kerberos = ["IMAP4REV1", "LOGINDISABLED", "AUTH=GSSAPI"];
        assert_eq!(
            how(&kerberos, "ada", "s3cret").unwrap_err().kind,
            "unsupported"
        );
        // SCRAM is listed by servers that cannot do it for every account,
        // so it is not chosen while a plain way is there.
        let both = ["AUTH=SCRAM-SHA-256", "AUTH=PLAIN"];
        assert_eq!(how(&both, "ada", "s3cret").unwrap(), Login);
        // A server that would not list anything is signed in to as before.
        assert_eq!(password_sign_in(None, "ada", "pässwörd").unwrap(), Login);
    }

    #[test]
    fn folder_names_survive_the_imap_encoding() {
        for name in ["INBOX", "Entwürfe", "Отправленные", "Clients/Acme & Sons"] {
            assert_eq!(decode_name(&encode_name(name)), name);
        }
        assert_eq!(encode_name("Entwürfe"), "Entw&APw-rfe");
    }

    #[test]
    fn a_name_that_is_not_modified_utf7_is_kept_as_the_server_sent_it() {
        // Each of these used to abort the app while the folder list loaded.
        for raw in [
            "Q&A - Archive",
            "Tom&Jerry",
            "Kunden &AOk",
            "&Jjo!-",
            "&A-",
            "&2D0-",
        ] {
            assert_eq!(decode_name(raw), raw);
            // Asked for again exactly as listed, so the folder still opens.
            assert_eq!(encode_name(raw), raw);
        }
    }

    #[test]
    fn a_lost_connection_in_a_step_the_command_can_do_without_is_not_forgotten() {
        // After the work: the command still answers, the session is dropped.
        let mut broken = false;
        assert_eq!(kept_noting(&mut broken, Ok::<u32, MailError>(7)), Some(7));
        let refused = MailError::new("server", "NO [CANNOT] not here");
        assert_eq!(kept_noting::<u32>(&mut broken, Err(refused)), None);
        assert!(!broken);
        let late = MailError::timeout("reading a folder");
        assert_eq!(kept_noting::<u32>(&mut broken, Err(late)), None);
        assert!(broken);

        // Before the work: a refusal is done without, a lost connection
        // stops the command before it acts on a connection out of step.
        let refused = MailError::new("server", "NO [CANNOT] not here");
        assert!(matches!(optional::<u32>(Err(refused)), Ok(None)));
        let closed = MailError::new("closed", "The server closed the connection");
        assert_eq!(
            optional::<u32>(Err(closed)).err().map(|e| e.kind),
            Some("closed")
        );
    }

    #[test]
    fn a_change_list_too_long_for_one_answer_is_not_cut_short() {
        assert_eq!(changed_uids(vec![3, 9, 3, 5]), Some(vec![9, 5, 3]));
        let at_limit: Vec<u32> = (1..=MAX_SEARCH_RESULTS as u32).collect();
        assert_eq!(
            changed_uids(at_limit).map(|u| u.len()),
            Some(MAX_SEARCH_RESULTS)
        );
        // Another app marked 50,000 messages read: the folder is read whole.
        assert_eq!(changed_uids((1..=50_000).collect()), None);
    }

    #[test]
    fn modified_utf7_decodes_as_rfc_3501_describes() {
        assert_eq!(decode_mutf7("&ZeVnLIqe-").as_deref(), Some("日本語"));
        assert_eq!(decode_mutf7("Mail & Co").as_deref(), None);
        assert_eq!(decode_mutf7("Mail &- Co").as_deref(), Some("Mail & Co"));
        assert_eq!(decode_mutf7("&2D3eAQ-").as_deref(), Some("😁"));
        // A lone surrogate is not text.
        assert_eq!(decode_mutf7("&2D0-"), None);
    }

    fn open_folder(read_only: bool, permanent: Option<&[&str]>) -> Selected {
        Selected {
            folder: "INBOX".into(),
            uid_validity: Some(1),
            read_only,
            permanent: permanent.map(|all| all.iter().map(|f| f.to_string()).collect()),
        }
    }

    #[test]
    fn a_page_is_counted_over_the_messages_not_marked_deleted() {
        // Nothing marked: the newest five, then the next five.
        assert_eq!(page_positions(12, &[], 1, 5), vec![12, 11, 10, 9, 8]);
        assert_eq!(page_positions(12, &[], 2, 5), vec![7, 6, 5, 4, 3]);
        assert_eq!(page_positions(12, &[], 3, 5), vec![2, 1]);
        assert!(page_positions(12, &[], 4, 5).is_empty());
        // Marked ones are passed over and the page is still full.
        assert_eq!(page_positions(12, &[9, 11, 12], 1, 5), vec![10, 8, 7, 6, 5]);
        assert_eq!(page_positions(12, &[9, 11, 12], 2, 5), vec![4, 3, 2, 1]);
        assert!(page_positions(12, &[9, 11, 12], 3, 5).is_empty());
        // Every message marked, and an empty folder.
        assert!(page_positions(3, &[1, 2, 3], 1, 5).is_empty());
        assert!(page_positions(0, &[], 1, 5).is_empty());
    }

    #[test]
    fn everything_marked_deleted_is_removed_only_when_it_is_all_ours() {
        assert!(only_ours(&[4, 9], &[9, 4, 12]));
        assert!(only_ours(&[], &[9]));
        // Message 7 was marked by another mail app.
        assert!(!only_ours(&[4, 7, 9], &[4, 9]));
    }

    #[test]
    fn a_read_only_folder_is_not_sent_changes() {
        let shared = open_folder(true, Some(&[]));
        assert_eq!(takes_changes(Some(&shared)).unwrap_err().kind, "readonly");
        assert!(takes_changes(Some(&open_folder(false, None))).is_ok());
        assert!(takes_changes(None).is_ok());
    }

    #[test]
    fn a_label_the_server_would_not_keep_is_refused_before_it_looks_saved() {
        // Exchange: the system flags and nothing else.
        let exchange = open_folder(
            false,
            Some(&["\\Seen", "\\Answered", "\\Flagged", "\\Deleted", "\\Draft"]),
        );
        assert!(keeps(Some(&exchange), "(\\Seen \\Flagged)").is_ok());
        assert_eq!(
            keeps(Some(&exchange), "(\\Seen Project)").unwrap_err().kind,
            "nolabels"
        );
        // Dovecot, Gmail: any keyword.
        let dovecot = open_folder(false, Some(&["\\Seen", "\\Deleted", "\\*"]));
        assert!(keeps(Some(&dovecot), "(Project $Forwarded)").is_ok());
        assert_eq!(
            keeps(Some(&dovecot), "(\\Flagged)").unwrap_err().kind,
            "readonly"
        );
        // A server that does not say keeps everything.
        assert!(keeps(Some(&open_folder(false, None)), "(Project)").is_ok());
    }

    #[test]
    fn only_atoms_are_written_into_a_store_command() {
        for ok in ["\\Seen", "\\Flagged", "$label1", "work", "NonJunk"] {
            assert!(valid_flag(ok), "{ok}");
        }
        for bad in [
            "",
            "\\",
            "two words",
            "a)b",
            "x\r\nA1 LOGOUT",
            "wild*",
            "q\"uote",
            "\\\\Seen",
        ] {
            assert!(!valid_flag(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_bad_flag_stops_the_whole_change() {
        assert!(flag_list(&["\\Seen".into(), "a b".into()]).is_err());
        assert_eq!(flag_list(&[]).unwrap(), None);
        assert_eq!(
            flag_list(&["\\Seen".into(), "work".into()])
                .unwrap()
                .as_deref(),
            Some("(\\Seen work)")
        );
    }

    #[test]
    fn settings_with_a_line_break_are_refused() {
        let settings = ImapSettings {
            host: "imap.example.com".into(),
            port: 993,
            security: Security::Tls,
            username: "alice@example.com\r\nA1 LOGOUT".into(),
            password: "correct horse".into(),
            auth: Auth::Password,
            allow_local: false,
            trusted_cert: None,
        };
        assert!(settings.validate().is_err());
    }
}
