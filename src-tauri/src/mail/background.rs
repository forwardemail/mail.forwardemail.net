//! Looking for new mail on a phone while the app is not on screen.
//!
//! iOS and Android suspend an app in the background and close its
//! connections, so the watcher the window starts (watch.rs) only lives while
//! the app is open. This module is the part of the engine that runs without
//! the window: the system starts it, it signs in to each account the user
//! chose, looks at the inbox and says what arrived, and the platform's own
//! code shows that as a notification. Nothing is fetched but the sender and
//! subject of new unread mail, and nothing leaves the phone except to the
//! account's own server.
//!
//! Three things start it (src-tauri/plugins/tauri-plugin-mail-background):
//!
//! - Android, a periodic job: `check`, about every fifteen minutes.
//! - Android, a foreground service: `watch`, which stays parked on each inbox
//!   with IMAP IDLE for as long as the service runs.
//! - iOS, background app refresh: `check`, when the system chooses.
//!
//! What it needs to sign in is handed over by the platform's code on every
//! call, from the device's own protected storage (the Android Keystore, the
//! iOS Keychain); this module keeps nothing on disk itself. What it learns
//! (how far each inbox had been read) goes back the same way.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::command;
use super::error::MailError;
use super::imap::{self, ImapSettings, Session};
use super::watch;

/// The most new messages one look at an inbox announces. More arrived in one
/// go is a mailing list or an import, and a screen full of notifications
/// helps nobody.
const MAX_ANNOUNCED: usize = 5;
/// How far back one look reads when many messages arrived since the last.
const LOOK_BACK: u32 = 50;
/// How often an inbox is read on a server without IDLE.
const POLL_EVERY: Duration = Duration::from_secs(5 * 60);
const MAX_TEXT: usize = 160;

/// What a notification may show, as chosen under Settings > Privacy &
/// Security (notificationPreviewLevel in notification-manager.js). The body
/// of a message is never read here, so "full" shows what "sender_subject"
/// does.
#[derive(Clone, Copy, Default, PartialEq, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Preview {
    Full,
    SenderSubject,
    Sender,
    #[default]
    None,
}

// No Debug: it holds the password.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Watched {
    email: String,
    imap: ImapSettings,
}

impl Watched {
    fn key(&self) -> String {
        self.email.trim().to_lowercase()
    }
}

/// What to do while the battery is low.
#[derive(Clone, Copy, Default, PartialEq, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum WhenLow {
    /// Look a quarter as often.
    #[default]
    Slower,
    /// Do not look until the phone is charging or the battery is back up.
    Pause,
}

/// How often to look, and how to go easier on a battery that is low. Chosen
/// under Settings, "New mail in the background" (mail-background.ts); every
/// value has a default, and one out of range is brought into it.
#[derive(Clone, Copy, PartialEq, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Options {
    /// Minutes between looks on a timer.
    interval: u32,
    /// Whether a low battery changes anything.
    battery: bool,
    /// The battery is low below this many percent. The system's own
    /// battery saver (Low Power Mode) counts as low at any level.
    threshold: u8,
    low: WhenLow,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            interval: 15,
            battery: true,
            threshold: 20,
            low: WhenLow::Slower,
        }
    }
}

/// The shortest time between looks either system allows a timer.
const SHORTEST_MINUTES: u32 = 15;
const LONGEST_MINUTES: u32 = 12 * 60;
/// How much further apart looks are while the battery is low.
const SLOWER_BY: u32 = 4;

/// The battery, as the phone reports it.
#[derive(Clone, Copy, Debug)]
pub struct Power {
    /// Percent, or None when the phone does not say (a simulator).
    pub level: Option<u8>,
    pub charging: bool,
    /// Android's Battery Saver or iOS's Low Power Mode is on.
    pub saver: bool,
}

/// What the phone should do right now.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// Keep a connection parked on each inbox (Android's service).
    connect: bool,
    /// Minutes between looks on the timer.
    minutes: u32,
    /// Do not look at all for now.
    paused: bool,
    /// The battery counts as low.
    low: bool,
}

/// Decide how to look, from what the user chose and the battery. `connect`
/// says the user chose a connection kept open over a timer.
///
/// A phone that is charging is never low, whatever its level. One that is
/// not, and is in its battery saver or under the threshold, gives up the
/// open connection (the radio it keeps awake is what costs) and either looks
/// a quarter as often or not at all.
fn plan(options: Options, connect: bool, power: Power) -> Plan {
    let minutes = options.interval.clamp(SHORTEST_MINUTES, LONGEST_MINUTES);
    let threshold = options.threshold.clamp(5, 90);
    let low = options.battery
        && !power.charging
        && (power.saver || power.level.is_some_and(|level| level < threshold));
    if !low {
        return Plan {
            connect,
            minutes,
            paused: false,
            low,
        };
    }
    match options.low {
        WhenLow::Slower => Plan {
            connect: false,
            minutes: (minutes * SLOWER_BY).min(LONGEST_MINUTES),
            paused: false,
            low,
        },
        // Still on the timer, to see when the battery is back.
        WhenLow::Pause => Plan {
            connect: false,
            minutes,
            paused: true,
            low,
        },
    }
}

/// The plan as JSON, for the platform's code. `level` is percent, or
/// negative when unknown. Options that cannot be read are the defaults.
pub fn plan_json(config: &str, connect: bool, level: i32, charging: bool, saver: bool) -> String {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct OnlyOptions {
        options: Options,
    }
    let options = serde_json::from_str::<OnlyOptions>(config)
        .unwrap_or_default()
        .options;
    let power = Power {
        level: u8::try_from(level.min(100)).ok(),
        charging,
        saver,
    };
    serde_json::to_string(&plan(options, connect, power)).unwrap_or_else(|_| failure("engine"))
}

/// The accounts to look at, as the app handed them over.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default)]
    preview: Preview,
    #[serde(default)]
    accounts: Vec<Watched>,
}

impl Config {
    /// Read and check the accounts. The app's command runs this before the
    /// settings are stored, and every run does again before using them.
    pub fn parse(json: &str) -> Result<Self, MailError> {
        let config: Config = serde_json::from_str(json)
            .map_err(|_| MailError::input("The background accounts are not valid"))?;
        if config.accounts.len() > super::MAX_ACCOUNTS {
            return Err(MailError::input("Too many accounts"));
        }
        for account in &config.accounts {
            let email = account.email.trim();
            if email.is_empty() || email.len() > 320 || email.chars().any(|c| c.is_control()) {
                return Err(MailError::input("An account's address is not valid"));
            }
            // A sign-in through a provider's page has a token that runs out
            // within the hour and no password. The phone apps have no such
            // sign-in, and the app hands none over.
            if account.imap.auth != imap::Auth::Password {
                return Err(MailError::input(
                    "An account that signs in through its provider cannot be checked in the background",
                ));
            }
            account.imap.validate()?;
        }
        Ok(config)
    }
}

/// How far an inbox had been read: the next UID the server will give out,
/// and the UIDVALIDITY it goes with.
#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mark {
    uid_validity: u32,
    uid_next: u32,
}

/// A password the server refused, and when.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refused {
    /// Enough of the password's SHA-256 to tell it from another.
    print: String,
    /// Seconds since 1970.
    at: u64,
}

/// How long a refused password is left alone. Every failed sign-in counts
/// against the account on the server, and one every fifteen minutes gets it
/// locked; one a day does not, and lets an account whose server refused it
/// by mistake come back by itself.
const REFUSED_FOR: Duration = Duration::from_secs(24 * 60 * 60);

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// What is kept between runs, by account. The platform's code stores it
/// beside the accounts.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    marks: HashMap<String, Mark>,
    /// Accounts whose password the server refused. They are left alone
    /// until the app hands over another password, or a day has passed.
    refused: HashMap<String, Refused>,
}

impl State {
    /// Whatever was kept, or nothing when it cannot be read.
    pub fn parse(json: &str) -> Self {
        serde_json::from_str(json).unwrap_or_default()
    }
}

type Shared = Arc<StdMutex<State>>;

fn locked(shared: &Shared) -> std::sync::MutexGuard<'_, State> {
    shared.lock().unwrap_or_else(|e| e.into_inner())
}

/// Enough of a secret's SHA-256 to tell two secrets apart, and no more.
fn fingerprint(secret: &str) -> String {
    ring::digest::digest(&ring::digest::SHA256, secret.as_bytes()).as_ref()[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// One new message, worded for a notification.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Arrived {
    account: String,
    uid: u32,
    title: String,
    body: String,
    /// The account it arrived in, when the level allows saying so.
    subtitle: String,
}

fn worded(preview: Preview, account: &str, uid: u32, sender: &str, subject: &str) -> Arrived {
    let show_sender = preview != Preview::None;
    let show_subject = matches!(preview, Preview::Full | Preview::SenderSubject);
    Arrived {
        account: account.to_string(),
        uid,
        title: if show_sender && !sender.is_empty() {
            sender.to_string()
        } else {
            "New email".to_string()
        },
        body: if show_subject {
            subject.to_string()
        } else {
            String::new()
        },
        subtitle: if show_sender {
            account.to_string()
        } else {
            String::new()
        },
    }
}

// ── Reading a sender and a subject ──────────────────────────────────────────

fn tidy(text: &str) -> String {
    // Line breaks and the like become spaces. Characters that are not shown
    // but change how the rest is (right-to-left overrides, zero-width
    // marks) are dropped: a sender could use them to make a notification
    // read as something else.
    let clean: String = text
        .chars()
        .filter(|c| {
            !matches!(c,
                '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
        })
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    clean.chars().take(MAX_TEXT).collect()
}

fn encoded_word() -> &'static regex::Regex {
    static WORD: OnceLock<regex::Regex> = OnceLock::new();
    WORD.get_or_init(|| {
        regex::Regex::new(r"=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=").expect("a valid pattern")
    })
}

fn q_decoded(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'_' => out.push(b' '),
            b'=' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
                match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    Some(byte) => {
                        out.push(byte);
                        i += 2;
                    }
                    None => out.push(b'='),
                }
            }
            other => out.push(other),
        }
        i += 1;
    }
    out
}

/// A header value with its encoded words (RFC 2047) read. A word that
/// cannot be read is left as it was written.
fn decoded(value: &str) -> String {
    let mut out = String::new();
    let mut last = 0;
    let mut after_word = false;
    for found in encoded_word().captures_iter(value) {
        let whole = found.get(0).expect("the match");
        let between = &value[last..whole.start()];
        // White space between two encoded words is not part of the text.
        if !(after_word && between.trim().is_empty()) {
            out.push_str(between);
        }
        let charset = found[1].split('*').next().unwrap_or_default();
        let bytes = if found[2].eq_ignore_ascii_case("b") {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD
                .decode(found[3].trim_end_matches('='))
                .or_else(|_| base64::engine::general_purpose::STANDARD.decode(&found[3]))
                .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(&found[3]))
                .ok()
        } else {
            Some(q_decoded(&found[3]))
        };
        match bytes {
            Some(bytes) => {
                let encoding = encoding_rs::Encoding::for_label(charset.as_bytes())
                    .unwrap_or(encoding_rs::UTF_8);
                out.push_str(&encoding.decode(&bytes).0);
            }
            None => out.push_str(whole.as_str()),
        }
        last = whole.end();
        after_word = true;
    }
    out.push_str(&value[last..]);
    out
}

/// The value of a header field, unfolded. Empty when the block has none.
fn field(header: &str, name: &str) -> String {
    let mut value: Option<String> = None;
    for line in header.split('\n') {
        let line = line.trim_end_matches('\r');
        if let Some(current) = value.as_mut() {
            if line.starts_with([' ', '\t']) {
                current.push(' ');
                current.push_str(line.trim());
                continue;
            }
            break;
        }
        if let Some((field, rest)) = line.split_once(':') {
            if field.trim().eq_ignore_ascii_case(name) {
                value = Some(rest.trim().to_string());
            }
        }
    }
    value.unwrap_or_default()
}

/// Who a message is from, as a person would say it: the name when the
/// header gives one, otherwise the address.
fn sender(from: &str) -> String {
    let (name, address) = match from.rsplit_once('<') {
        Some((name, rest)) => (name, rest.split('>').next().unwrap_or_default()),
        None => ("", from),
    };
    let name = tidy(&decoded(name));
    let name = name.trim_matches(['"', '\'', ' ']);
    if name.is_empty() {
        tidy(address)
    } else {
        name.to_string()
    }
}

fn sender_and_subject(header: &[u8]) -> (String, String) {
    let text = String::from_utf8_lossy(header);
    (
        sender(&field(&text, "from")),
        tidy(&decoded(&field(&text, "subject"))),
    )
}

// ── One look at an inbox ────────────────────────────────────────────────────

/// The two header fields, and no more than their first few kilobytes: a
/// server is not trusted to keep them short.
const NEW_MAIL_QUERY: &str = "(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)]<0.4096>)";

/// Open the inbox, read-only, and say what arrived since `before`. With no
/// `before` (the first look, or the server renumbered the folder) nothing is
/// announced: there is no telling what is new.
async fn look(
    session: &mut Session,
    account: &str,
    before: Option<Mark>,
    preview: Preview,
) -> Result<(Mark, Vec<Arrived>), MailError> {
    let opened = imap::examine(session, "INBOX").await?;
    let uid_validity = opened.uid_validity.ok_or_else(|| {
        MailError::new("server", "The server did not say how the inbox is numbered")
    })?;
    let before = before.filter(|mark| mark.uid_validity == uid_validity);
    let uid_next = match opened.uid_next {
        Some(next) => next,
        // A server need not say (RFC 3501, 7.3.1). The newest message's
        // number says as much.
        None if opened.exists == 0 => before.map_or(1, |mark| mark.uid_next),
        None => imap::timed(
            imap::COMMAND_TIMEOUT,
            "reading the inbox",
            command::fetch(session, "FETCH * (UID)"),
        )
        .await?
        .iter()
        .filter_map(|fetched| fetched.uid())
        .max()
        .map_or(1, |uid| uid.saturating_add(1)),
    };
    let now = Mark {
        uid_validity,
        uid_next,
    };
    let Some(before) = before else {
        return Ok((now, Vec::new()));
    };
    if uid_next <= before.uid_next {
        return Ok((before, Vec::new()));
    }
    let from = before.uid_next.max(uid_next.saturating_sub(LOOK_BACK));
    let fetched = imap::timed(
        imap::COMMAND_TIMEOUT,
        "reading new mail",
        command::fetch(session, &format!("UID FETCH {from}:* {NEW_MAIL_QUERY}")),
    )
    .await?;
    let mut arrived: Vec<Arrived> = fetched
        .iter()
        .filter_map(|message| {
            let uid = message.uid()?;
            let header = message.header()?;
            // "n:*" always answers with the newest message, new or not.
            let unread = !message
                .flags()
                .iter()
                .any(|flag| flag.eq_ignore_ascii_case("\\Seen"));
            if uid < from || uid >= uid_next || message.is_deleted() || !unread {
                return None;
            }
            let (sender, subject) = sender_and_subject(header);
            Some(worded(preview, account, uid, &sender, &subject))
        })
        .collect();
    arrived.sort_by_key(|message| message.uid);
    arrived.dedup_by_key(|message| message.uid);
    let skip = arrived.len().saturating_sub(MAX_ANNOUNCED);
    Ok((now, arrived.split_off(skip)))
}

/// Sign in to an account, unless its password was refused lately.
async fn sign_in(account: &Watched, shared: &Shared) -> Result<Session, MailError> {
    let key = account.key();
    let print = fingerprint(&account.imap.password);
    let held = locked(shared).refused.get(&key).is_some_and(|refused| {
        refused.print == print && now().saturating_sub(refused.at) < REFUSED_FOR.as_secs()
    });
    if held {
        return Err(MailError::new("auth", "This account has to sign in again"));
    }
    let result = imap::login(&account.imap).await;
    match &result {
        Err(err) if err.kind == "auth" => {
            locked(shared)
                .refused
                .insert(key, Refused { print, at: now() });
        }
        Err(_) => {}
        Ok(_) => {
            locked(shared).refused.remove(&key);
        }
    }
    result
}

/// Look at an account's inbox once, for no longer than `limit`. How far it
/// was read is given back with the mail and not remembered here: remembered
/// without the mail being told of, that mail would never be.
async fn check_account(
    account: &Watched,
    preview: Preview,
    shared: &Shared,
    limit: Duration,
) -> Result<(Mark, Vec<Arrived>), MailError> {
    let until = tokio::time::Instant::now() + limit;
    let (mut session, looked) = tokio::time::timeout_at(until, async {
        let mut session = sign_in(account, shared).await?;
        let before = locked(shared).marks.get(&account.key()).copied();
        let looked = look(&mut session, &account.email, before, preview).await;
        Ok::<_, MailError>((session, looked))
    })
    .await
    .map_err(|_| MailError::timeout("looking for new mail"))??;
    // A slow goodbye does not take away what was found.
    let goodbye = until.min(tokio::time::Instant::now() + Duration::from_secs(5));
    let _ = tokio::time::timeout_at(goodbye, session.logout()).await;
    looked
}

/// Forget what was kept for accounts that are no longer in the list.
fn pruned(mut state: State, config: &Config) -> State {
    let keys: Vec<String> = config.accounts.iter().map(Watched::key).collect();
    state.marks.retain(|key, _| keys.contains(key));
    state.refused.retain(|key, _| keys.contains(key));
    state
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Failed {
    account: String,
    kind: &'static str,
}

/// What one round of looking found.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    state: State,
    mail: Vec<Arrived>,
    /// How many inboxes were read.
    looked: usize,
    failed: Vec<Failed>,
}

/// Look at every account's inbox once, all at the same time, giving each no
/// longer than `limit`: the system allows a background run a short time and
/// ends the app when it is overrun.
async fn check(config: &Config, shared: &Shared, limit: Duration) -> Outcome {
    let looks = config.accounts.iter().map(|account| {
        let shared = shared.clone();
        async move {
            let found = check_account(account, config.preview, &shared, limit).await;
            (account, found)
        }
    });
    let mut mail = Vec::new();
    let mut failed = Vec::new();
    let mut looked = 0;
    for (account, found) in futures_util::future::join_all(looks).await {
        match found {
            Ok((mark, arrived)) => {
                looked += 1;
                locked(shared).marks.insert(account.key(), mark);
                mail.extend(arrived);
            }
            Err(err) => failed.push(Failed {
                account: account.email.clone(),
                kind: err.kind,
            }),
        }
    }
    let state = locked(shared).clone();
    Outcome {
        state,
        mail,
        looked,
        failed,
    }
}

// ── Staying parked on the inboxes ───────────────────────────────────────────

/// What a watch says while it runs.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Event {
    Mail(Vec<Arrived>),
    /// What to keep for the next run. Sent whenever it changed.
    State(State),
}

type Events = tokio::sync::mpsc::UnboundedSender<Event>;

async fn watch_connected(
    account: &Watched,
    preview: Preview,
    shared: &Shared,
    events: &Events,
    retry: &mut Duration,
) -> Result<(), MailError> {
    let mut session = sign_in(account, shared).await?;
    let idle = imap::has_capability(&mut session, "IDLE").await?;
    loop {
        let key = account.key();
        let before = locked(shared).marks.get(&key).copied();
        let (mark, arrived) = look(&mut session, &account.email, before, preview).await?;
        locked(shared).marks.insert(key, mark);
        let moved = before != Some(mark);
        // A full round trip worked, so the next failure starts from a short wait.
        *retry = watch::FIRST_RETRY;
        if moved {
            let _ = events.send(Event::State(locked(shared).clone()));
        }
        if !arrived.is_empty() {
            let _ = events.send(Event::Mail(arrived));
        }
        // Something arrived: look once more before waiting. What the server
        // says about a second message while the first is being read is not
        // repeated once the wait begins.
        if moved {
            continue;
        }
        if !idle {
            tokio::time::sleep(POLL_EVERY).await;
            continue;
        }
        // Parked until something other than a flag changes, or the round
        // runs out with nothing said: then the inbox is read anyway, so a
        // change that went unheard is found within minutes.
        loop {
            let heard = watch::idle_round(&mut session, watch::IDLE_FOR).await?;
            let only_flags =
                !heard.is_empty() && heard.iter().all(|said| *said == watch::Said::Flags);
            if !only_flags {
                break;
            }
        }
    }
}

/// Runs until aborted, or until the server refuses the password.
async fn watch_account(account: Watched, preview: Preview, shared: Shared, events: Events) {
    let mut retry = watch::FIRST_RETRY;
    loop {
        if let Err(err) = watch_connected(&account, preview, &shared, &events, &mut retry).await {
            if err.kind == "auth" {
                let _ = events.send(Event::State(locked(&shared).clone()));
                return;
            }
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(watch::LAST_RETRY);
    }
}

/// Stay on every account's inbox and `tell` what arrives, until `stopped`.
/// `tell` runs on the caller's own thread, between waits.
pub async fn watch_all(
    config: Config,
    state: State,
    mut tell: impl FnMut(Event),
    stopped: impl std::future::Future<Output = ()>,
) {
    let shared: Shared = Arc::new(StdMutex::new(pruned(state, &config)));
    let (events, mut heard) = tokio::sync::mpsc::unbounded_channel();
    let tasks: Vec<_> = config
        .accounts
        .iter()
        .cloned()
        .map(|account| {
            tokio::spawn(watch_account(
                account,
                config.preview,
                shared.clone(),
                events.clone(),
            ))
        })
        .collect();
    drop(events);
    let mut stopped = std::pin::pin!(stopped);
    loop {
        let next = std::pin::pin!(heard.recv());
        match futures_util::future::select(next, stopped.as_mut()).await {
            futures_util::future::Either::Left((Some(event), _)) => tell(event),
            // Every account ended (refused passwords), or it was stopped.
            _ => break,
        }
    }
    for task in &tasks {
        task.abort();
    }
}

// ── Called by the platform's code ───────────────────────────────────────────

type Runs = std::collections::HashSet<u64>;

/// The runs that were told to stop. The platform's code numbers each run it
/// starts and stops it by that number, so stopping one run leaves the others
/// alone, and a stop that comes before the run has got going is not lost.
fn stops() -> &'static tokio::sync::watch::Sender<Runs> {
    static STOPS: OnceLock<tokio::sync::watch::Sender<Runs>> = OnceLock::new();
    STOPS.get_or_init(|| tokio::sync::watch::channel(Runs::new()).0)
}

/// End the run with this number, whether it has begun or is about to.
pub fn stop(run: u64) {
    stops().send_modify(|runs| {
        runs.insert(run);
    });
}

/// Completes once `stop` was called for this run, before or after.
async fn stopped(run: u64) {
    let mut told = stops().subscribe();
    loop {
        if told.borrow_and_update().contains(&run) {
            return;
        }
        if told.changed().await.is_err() {
            return std::future::pending().await;
        }
    }
}

/// The run is over: its number is not kept.
fn finished(run: u64) {
    stops().send_if_modified(|runs| runs.remove(&run));
}

/// The list of local servers the user allowed (local_hosts.rs), read from the
/// app's own folder: a run the system started has no app to have read it.
fn load_allowed(dir: &str) {
    if !dir.is_empty() {
        let path = std::path::Path::new(dir).join(super::local_hosts::FILE_NAME);
        super::local_hosts::load_once_from(&path);
    }
}

fn failure(message: &str) -> String {
    serde_json::json!({ "error": message }).to_string()
}

/// One round over every account, as JSON in and out. Never longer than
/// `seconds`, and less when `stop(run)` is called.
pub fn check_json(config: &str, state: &str, dir: &str, seconds: u64, run: u64) -> String {
    let config = match Config::parse(config) {
        Ok(config) => config,
        Err(err) => return failure(&err.message),
    };
    load_allowed(dir);
    let shared: Shared = Arc::new(StdMutex::new(pruned(State::parse(state), &config)));
    let limit = Duration::from_secs(seconds.clamp(5, 120));
    let outcome = tauri::async_runtime::block_on(async {
        let round = std::pin::pin!(check(&config, &shared, limit));
        match futures_util::future::select(round, std::pin::pin!(stopped(run))).await {
            futures_util::future::Either::Left((outcome, _)) => outcome,
            // Cut short: nothing is announced, so no inbox counts as read
            // further than before, and what was learned on the way (a
            // refused password) is still kept.
            futures_util::future::Either::Right(_) => Outcome {
                state: locked(&shared).clone(),
                mail: Vec::new(),
                looked: 0,
                failed: Vec::new(),
            },
        }
    });
    finished(run);
    serde_json::to_string(&outcome).unwrap_or_else(|_| failure("engine"))
}

/// Stay on the inboxes until `stop(run)`, handing each event to `tell` as
/// JSON. Returns an error's text when the accounts cannot be read. Android's
/// service calls it; iOS has nothing that could.
#[cfg_attr(target_os = "ios", allow(dead_code))]
pub fn watch_json(
    config: &str,
    state: &str,
    dir: &str,
    run: u64,
    mut tell: impl FnMut(String),
) -> String {
    let config = match Config::parse(config) {
        Ok(config) => config,
        Err(err) => return failure(&err.message),
    };
    load_allowed(dir);
    let state = State::parse(state);
    tauri::async_runtime::block_on(watch_all(
        config,
        state,
        |event| {
            if let Ok(json) = serde_json::to_string(&event) {
                tell(json);
            }
        },
        stopped(run),
    ));
    finished(run);
    "{}".to_string()
}

#[cfg(target_os = "android")]
mod android {
    //! net.forwardemail.mailbackground.Engine (Engine.kt).
    use jni::objects::{JObject, JString, JValue};
    use jni::sys::{jboolean, jint, jlong, jstring};
    use jni::JNIEnv;

    fn text(env: &mut JNIEnv<'_>, value: &JString<'_>) -> String {
        env.get_string(value).map(Into::into).unwrap_or_default()
    }

    fn answer(env: &mut JNIEnv<'_>, value: String) -> jstring {
        env.new_string(value)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }

    #[no_mangle]
    pub extern "system" fn Java_net_forwardemail_mailbackground_Engine_check<'l>(
        mut env: JNIEnv<'l>,
        _this: JObject<'l>,
        config: JString<'l>,
        state: JString<'l>,
        dir: JString<'l>,
        seconds: jint,
        run: jlong,
    ) -> jstring {
        let (config, state, dir) = (
            text(&mut env, &config),
            text(&mut env, &state),
            text(&mut env, &dir),
        );
        let result = std::panic::catch_unwind(|| {
            super::check_json(&config, &state, &dir, seconds.max(0) as u64, run as u64)
        })
        .unwrap_or_else(|_| super::failure("engine"));
        answer(&mut env, result)
    }

    #[no_mangle]
    pub extern "system" fn Java_net_forwardemail_mailbackground_Engine_watch<'l>(
        mut env: JNIEnv<'l>,
        _this: JObject<'l>,
        config: JString<'l>,
        state: JString<'l>,
        dir: JString<'l>,
        run: jlong,
        listener: JObject<'l>,
    ) -> jstring {
        let (config, state, dir) = (
            text(&mut env, &config),
            text(&mut env, &state),
            text(&mut env, &dir),
        );
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            super::watch_json(&config, &state, &dir, run as u64, |event| {
                // One local reference an event, given back at once: this
                // call stays on the thread for as long as the service runs.
                let Ok(event) = env.new_string(event) else {
                    return;
                };
                let told = env.call_method(
                    &listener,
                    "onEvent",
                    "(Ljava/lang/String;)V",
                    &[JValue::Object(&event)],
                );
                if told.is_err() {
                    let _ = env.exception_clear();
                }
                let _ = env.delete_local_ref(event);
            })
        }))
        .unwrap_or_else(|_| super::failure("engine"));
        answer(&mut env, result)
    }

    #[no_mangle]
    pub extern "system" fn Java_net_forwardemail_mailbackground_Engine_plan<'l>(
        mut env: JNIEnv<'l>,
        _this: JObject<'l>,
        config: JString<'l>,
        connect: jboolean,
        level: jint,
        charging: jboolean,
        saver: jboolean,
    ) -> jstring {
        let config = text(&mut env, &config);
        let result = std::panic::catch_unwind(|| {
            super::plan_json(&config, connect != 0, level, charging != 0, saver != 0)
        })
        .unwrap_or_else(|_| super::failure("engine"));
        answer(&mut env, result)
    }

    #[no_mangle]
    pub extern "system" fn Java_net_forwardemail_mailbackground_Engine_stop<'l>(
        _env: JNIEnv<'l>,
        _this: JObject<'l>,
        run: jlong,
    ) {
        super::stop(run as u64);
    }
}

#[cfg(any(target_os = "ios", test))]
pub mod ios {
    //! Called from MailBackgroundPlugin.swift, which is handed these when
    //! the app starts (`background_engine` in mod.rs).
    use std::ffi::{c_char, CStr, CString};

    unsafe fn text(value: *const c_char) -> String {
        if value.is_null() {
            return String::new();
        }
        CStr::from_ptr(value).to_string_lossy().into_owned()
    }

    /// One round over every account. The answer is JSON, and is given back
    /// with `fe_mail_background_free`.
    ///
    /// # Safety
    /// Each argument is null or a NUL-terminated string that stays valid for
    /// the call.
    pub unsafe extern "C" fn fe_mail_background_check(
        config: *const c_char,
        state: *const c_char,
        dir: *const c_char,
        seconds: u32,
        run: u64,
    ) -> *mut c_char {
        let (config, state, dir) = (text(config), text(state), text(dir));
        let result = std::panic::catch_unwind(|| {
            super::check_json(&config, &state, &dir, u64::from(seconds), run)
        })
        .unwrap_or_else(|_| super::failure("engine"));
        CString::new(result)
            .map(CString::into_raw)
            .unwrap_or(std::ptr::null_mut())
    }

    /// # Safety
    /// `answer` is null or came from `fe_mail_background_check`, and is not
    /// used again.
    pub unsafe extern "C" fn fe_mail_background_free(answer: *mut c_char) {
        if !answer.is_null() {
            drop(CString::from_raw(answer));
        }
    }

    pub extern "C" fn fe_mail_background_stop(run: u64) {
        super::stop(run);
    }

    /// What to do right now, given the battery: JSON, given back with
    /// `fe_mail_background_free`. `level` is percent, or negative when the
    /// phone does not say; the rest are 0 or 1.
    ///
    /// # Safety
    /// `config` is null or a NUL-terminated string that stays valid for the
    /// call.
    pub unsafe extern "C" fn fe_mail_background_plan(
        config: *const c_char,
        connect: i32,
        level: i32,
        charging: i32,
        saver: i32,
    ) -> *mut c_char {
        let config = text(config);
        let result = std::panic::catch_unwind(|| {
            super::plan_json(&config, connect != 0, level, charging != 0, saver != 0)
        })
        .unwrap_or_else(|_| super::failure("engine"));
        CString::new(result)
            .map(CString::into_raw)
            .unwrap_or(std::ptr::null_mut())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_sender_and_a_subject_however_they_are_written() {
        let header = b"Subject: =?UTF-8?B?UsOpdW5pb24gZHUgY29taXTDqQ==?=\r\nFrom: =?ISO-8859-1?Q?Ren=E9e_Dupont?=\r\n <renee@example.com>\r\n\r\n";
        assert_eq!(
            sender_and_subject(header),
            ("Renée Dupont".to_string(), "Réunion du comité".to_string())
        );
        // A name in quotes, no name at all, and a bare address.
        assert_eq!(sender("\"Bob Stone\" <bob@example.com>"), "Bob Stone");
        assert_eq!(sender("<bob@example.com>"), "bob@example.com");
        assert_eq!(sender("bob@example.com"), "bob@example.com");
        // Two encoded words in a row are one piece of text; plain text
        // around them keeps its spaces.
        assert_eq!(
            decoded("=?utf-8?Q?Hello_?= =?utf-8?Q?there?= and more"),
            "Hello there and more"
        );
        // Japanese, in its own character set.
        assert_eq!(decoded("=?ISO-2022-JP?B?GyRCRnxLXDhsGyhC?="), "日本語");
        // A word that cannot be read stays as written, and a field folded
        // over lines is one line.
        assert_eq!(decoded("=?utf-8?B?!!!?="), "=?utf-8?B?!!!?=");
        assert_eq!(
            field("X: 1\r\nSubject: a\r\n\tb\r\nY: 2\r\n", "subject"),
            "a b"
        );
        assert_eq!(field("X: 1\r\n", "subject"), "");
    }

    #[test]
    fn line_breaks_and_length_cannot_shape_a_notification() {
        assert_eq!(tidy("Invoice\r\n\u{0007}  due"), "Invoice due");
        assert_eq!(tidy(&"a".repeat(500)).len(), MAX_TEXT);
    }

    #[test]
    fn a_notification_shows_what_the_level_allows() {
        let all = worded(Preview::Full, "me@example.com", 7, "Bob", "Lunch?");
        assert_eq!(
            (all.title.as_str(), all.body.as_str(), all.subtitle.as_str()),
            ("Bob", "Lunch?", "me@example.com")
        );
        let sender = worded(Preview::Sender, "me@example.com", 7, "Bob", "Lunch?");
        assert_eq!((sender.title.as_str(), sender.body.as_str()), ("Bob", ""));
        let none = worded(Preview::None, "me@example.com", 7, "Bob", "Lunch?");
        assert_eq!(
            (
                none.title.as_str(),
                none.body.as_str(),
                none.subtitle.as_str()
            ),
            ("New email", "", "")
        );
        // No level given is the one that shows nothing.
        let config = Config::parse(r#"{"accounts":[]}"#).unwrap();
        assert!(config.preview == Preview::None);
    }

    fn account(extra: &str) -> String {
        format!(
            r#"{{"accounts":[{{"email":"me@example.com","imap":{{"host":"imap.example.com","port":993,"security":"tls","username":"me@example.com","password":"secret"{extra}}}}}]}}"#
        )
    }

    #[test]
    fn accounts_are_checked_before_they_are_used() {
        assert!(Config::parse(&account("")).is_ok());
        assert!(Config::parse("not json").is_err());
        assert!(Config::parse(&account("").replace("imap.example.com", "bad host")).is_err());
        assert!(Config::parse(&account("").replace("\"secret\"", "\"\"")).is_err());
        assert!(Config::parse(
            &account("").replace("\"me@example.com\",\"imap\"", "\"\",\"imap\"")
        )
        .is_err());
        // A sign-in through a provider's page is not one to keep on the phone.
        assert!(Config::parse(&account(r#","auth":"xoauth2""#)).is_err());
        // The page cannot allow a local server by saying so.
        let local = Config::parse(&account(r#","allowLocal":true"#)).unwrap();
        assert!(!local.accounts[0].imap.allow_local);
    }

    #[test]
    fn what_was_kept_survives_a_round_trip_and_bad_text() {
        let mut state = State::default();
        state.marks.insert(
            "me@example.com".into(),
            Mark {
                uid_validity: 9,
                uid_next: 42,
            },
        );
        state.marks.insert(
            "gone@example.com".into(),
            Mark {
                uid_validity: 1,
                uid_next: 2,
            },
        );
        let json = serde_json::to_string(&state).unwrap();
        let config = Config::parse(&account("")).unwrap();
        let back = pruned(State::parse(&json), &config);
        assert_eq!(back.marks.len(), 1);
        assert_eq!(back.marks["me@example.com"].uid_next, 42);
        assert!(State::parse("").marks.is_empty());
        assert!(State::parse("{\"marks\":7}").marks.is_empty());
    }

    #[test]
    fn a_refused_password_is_left_alone_for_a_day_or_until_it_changes() {
        tauri::async_runtime::block_on(async {
            // A server name that does not exist: a sign-in that is tried
            // fails on the name, and one that is held back says "auth".
            let config =
                Config::parse(&account("").replace("imap.example.com", "mail.invalid")).unwrap();
            let shared: Shared = Arc::new(StdMutex::new(State::default()));
            let refuse = |print: &str, at: u64| {
                locked(&shared).refused.insert(
                    "me@example.com".into(),
                    Refused {
                        print: print.into(),
                        at,
                    },
                );
            };
            let kind = || async {
                sign_in(&config.accounts[0], &shared)
                    .await
                    .err()
                    .unwrap()
                    .kind
            };

            refuse(&fingerprint("secret"), now());
            assert_eq!(kind().await, "auth");
            // Another password is tried.
            refuse(&fingerprint("older"), now());
            assert_ne!(kind().await, "auth");
            // So is the same one, a day on.
            refuse(&fingerprint("secret"), now() - REFUSED_FOR.as_secs() - 1);
            assert_ne!(kind().await, "auth");
        });
    }

    #[test]
    fn the_calls_the_platform_makes_answer_in_json() {
        let bad = check_json("nope", "", "", 5, 101);
        assert!(bad.contains("\"error\""), "{bad}");
        let none: serde_json::Value =
            serde_json::from_str(&check_json(r#"{"accounts":[]}"#, "junk", "", 5, 102)).unwrap();
        assert_eq!(none["mail"], serde_json::json!([]));
        assert_eq!(none["failed"], serde_json::json!([]));
        assert_eq!(none["looked"], 0);
        assert!(none["state"]["marks"].is_object());

        // The same through the C names iOS is handed.
        let config = std::ffi::CString::new(r#"{"accounts":[]}"#).unwrap();
        unsafe {
            let answer = ios::fe_mail_background_check(
                config.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                5,
                103,
            );
            let text = std::ffi::CStr::from_ptr(answer)
                .to_str()
                .unwrap()
                .to_string();
            ios::fe_mail_background_free(answer);
            assert!(text.contains("\"mail\":[]"), "{text}");
            ios::fe_mail_background_free(std::ptr::null_mut());
        }
        // (a stop for a run that is over, or never was, does nothing)
        ios::fe_mail_background_stop(103);
        finished(103);

        // A watch with no accounts ends on its own.
        let mut events = 0;
        assert_eq!(
            watch_json(r#"{"accounts":[]}"#, "", "", 104, |_| events += 1),
            "{}"
        );
        assert_eq!(events, 0);
    }

    #[test]
    fn a_stop_that_comes_first_is_not_lost_and_stops_only_its_own_run() {
        // A run is told to stop before it has begun (the service was ended
        // while its thread was still starting). It ends at once: the
        // account's server is never reached, so nothing failed either.
        let config = account("").replace("imap.example.com", "mail.invalid");
        stop(201);
        let cut: serde_json::Value =
            serde_json::from_str(&check_json(&config, "", "", 30, 201)).unwrap();
        assert_eq!(cut["failed"], serde_json::json!([]));
        assert_eq!(cut["looked"], 0);

        // Another run is not stopped by it, and gets as far as the name.
        let ran: serde_json::Value =
            serde_json::from_str(&check_json(&config, "", "", 30, 202)).unwrap();
        assert_eq!(ran["failed"][0]["account"], "me@example.com");

        // And the number is free again once its run is over.
        let again: serde_json::Value =
            serde_json::from_str(&check_json(&config, "", "", 30, 201)).unwrap();
        assert_eq!(again["failed"][0]["account"], "me@example.com");
    }

    #[test]
    fn what_a_run_learned_is_kept_when_it_is_cut_short() {
        tauri::async_runtime::block_on(async {
            let config = Config::parse(&account("")).unwrap();
            let shared: Shared = Arc::new(StdMutex::new(State::default()));
            locked(&shared).refused.insert(
                "me@example.com".into(),
                Refused {
                    print: fingerprint("secret"),
                    at: now(),
                },
            );
            // Refused on the way, with no server asked.
            let outcome = check(&config, &shared, Duration::from_secs(5)).await;
            assert_eq!(outcome.failed[0].kind, "auth");
            assert!(outcome.state.refused.contains_key("me@example.com"));
        });
    }

    #[test]
    fn the_battery_decides_how_often_to_look() {
        let on = |level: u8, charging: bool, saver: bool| Power {
            level: Some(level),
            charging,
            saver,
        };
        let defaults = Options::default();
        // A full battery: as chosen.
        assert_eq!(
            plan(defaults, true, on(80, false, false)),
            Plan {
                connect: true,
                minutes: 15,
                paused: false,
                low: false
            }
        );
        // Under the threshold and not charging: no open connection, and a
        // quarter as often.
        assert_eq!(
            plan(defaults, true, on(19, false, false)),
            Plan {
                connect: false,
                minutes: 60,
                paused: false,
                low: true
            }
        );
        // At the threshold is not under it.
        assert!(!plan(defaults, true, on(20, false, false)).low);
        // The system's battery saver counts at any level.
        assert!(plan(defaults, false, on(90, false, true)).low);
        // Charging is never low.
        assert!(plan(defaults, true, on(3, true, true)).connect);
        // A phone that does not say its level is not taken for empty.
        let unknown = Power {
            level: None,
            charging: false,
            saver: false,
        };
        assert!(!plan(defaults, false, unknown).low);

        // Told to stop when low: paused, still on the timer to see it end.
        let pause = Options {
            low: WhenLow::Pause,
            ..defaults
        };
        assert_eq!(
            plan(pause, true, on(5, false, false)),
            Plan {
                connect: false,
                minutes: 15,
                paused: true,
                low: true
            }
        );
        // Told to leave the battery out of it.
        let never = Options {
            battery: false,
            ..defaults
        };
        assert_eq!(
            plan(never, true, on(1, false, true)),
            Plan {
                connect: true,
                minutes: 15,
                paused: false,
                low: false
            }
        );
        // Values out of range are brought into it.
        let odd = Options {
            interval: 1,
            threshold: 200,
            ..defaults
        };
        let planned = plan(odd, false, on(89, false, false));
        // (fifteen minutes at the least, then a quarter as often for being low)
        assert_eq!((planned.minutes, planned.low), (60, true));
        let long = Options {
            interval: 600,
            ..defaults
        };
        assert_eq!(plan(long, false, on(5, false, false)).minutes, 720);
    }

    #[test]
    fn the_plan_reads_its_options_from_what_the_app_handed_over() {
        let config = r#"{"options":{"interval":30,"threshold":50,"low":"pause"},"accounts":[]}"#;
        let planned: serde_json::Value =
            serde_json::from_str(&plan_json(config, true, 40, false, false)).unwrap();
        assert_eq!(
            planned,
            serde_json::json!({"connect": false, "minutes": 30, "paused": true, "low": true})
        );
        // No options, text that is not JSON, and a level the phone does not
        // know: the defaults, and not low.
        for config in [r#"{"accounts":[]}"#, "nope", ""] {
            let planned: serde_json::Value =
                serde_json::from_str(&plan_json(config, true, -1, false, false)).unwrap();
            assert_eq!(
                planned,
                serde_json::json!({"connect": true, "minutes": 15, "paused": false, "low": false})
            );
        }
        // The same through the C name iOS is handed.
        let text = std::ffi::CString::new(config).unwrap();
        unsafe {
            let answer = ios::fe_mail_background_plan(text.as_ptr(), 0, 90, 0, 1);
            let planned = std::ffi::CStr::from_ptr(answer)
                .to_str()
                .unwrap()
                .to_string();
            ios::fe_mail_background_free(answer);
            assert!(planned.contains("\"paused\":true"), "{planned}");
        }
    }

    #[test]
    fn text_that_is_not_shown_cannot_reorder_a_notification() {
        assert_eq!(
            tidy("Pay\u{202E}moc.elpmaxe\u{2069}\u{200B} now"),
            "Paymoc.elpmaxe now"
        );
    }
}
