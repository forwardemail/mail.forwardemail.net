//! The mail engine for the Forward Email browser extension.
//!
//! A web page cannot open a connection to a mail server. The extension can
//! start a program on the computer and talk to it (native messaging), and
//! the program it starts is this app: launched by a browser instead of by
//! the user, it shows no window and answers the same commands the desktop
//! window uses, over its standard input and output. So webmail in a browser
//! gets the same engine, with the same rules, and nothing new to install
//! beside the desktop app.
//!
//! Who may talk to it:
//!
//! - the browser only starts it for the extensions its registration names
//!   (`register`), and the extension it was started for is checked here too
//! - the extension only passes on what a Forward Email page asks (its
//!   manifest lists the pages), never an email's own frame
//! - everything `MailState` enforces for the desktop window holds here: rate
//!   limits, no local network without the user's consent, TLS before any
//!   password
//!
//! The messages are the browsers' native messaging format: a length (four
//! bytes, this computer's byte order) and that many bytes of JSON. The
//! terminal client (src/cli/engine.ts) starts the engine as a program of its
//! own (engine/), with no app around it, and talks to it the same way.
//!
//! - request: `{"id": 7, "cmd": "imap_rows", "args": {...}}`
//! - answer: `{"id": 7, "ok": true, "result": ...}` or
//!   `{"id": 7, "ok": false, "error": {"kind": "auth", "message": "..."}}`
//! - news: `{"event": "mail:changed", "payload": {...}}`
//!
//! A browser refuses a message from here larger than 1 MB, so a long answer
//! is cut into parts, `{"id": 7, "part": 0, "of": 3, "data": "..."}`, which
//! the extension joins and reads as one answer. Bytes (a message, an
//! attachment) are sent as `{"$bytes": "<base64>"}`.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use base64::Engine;
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};

use super::{local_hosts, oauth, watch, MailError, MailState};

/// The name browsers know the host by. Also the name of its registration.
pub const HOST_NAME: &str = "net.forwardemail.mail";
/// The extension as Firefox names it (extension/wxt.config.ts).
const FIREFOX_ID: &str = "mail-engine@forwardemail.net";
/// The extension as Chromium browsers name it: the id that goes with the
/// `key` in extension/wxt.config.ts, and the ids the stores gave it, set at
/// build time (comma separated).
const CHROME_DEV_ID: &str = "efabmafhppaiemldgjfnamjelepgjeca";
const CHROME_STORE_IDS: Option<&str> = option_env!("FE_EXTENSION_CHROME_IDS");

/// The app's settings folder name (tauri.conf.json `identifier`).
const APP_IDENTIFIER: &str = "net.forwardemail.mail";

/// The largest request read. A message to send is at most 64 MB, base64.
const MAX_REQUEST: usize = 128 * 1024 * 1024;
/// How much of an answer goes in one part. Its text is written inside a
/// JSON string, where a quote mark takes two bytes, so this stays well
/// under half of the browsers' 1 MB.
const PART: usize = 300 * 1024;
/// How many commands run at once (see `serve`).
const MAX_RUNNING: usize = 32;

fn chrome_ids() -> Vec<String> {
    ids_from(CHROME_STORE_IDS, cfg!(debug_assertions))
}

/// The development id is public (anyone can load an extension under it), so
/// a release build that was given the stores' ids answers only to those.
fn ids_from(store: Option<&str>, debug: bool) -> Vec<String> {
    let store: Vec<String> = store
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|id| id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)))
        .map(str::to_string)
        .collect();
    if store.is_empty() || debug {
        std::iter::once(CHROME_DEV_ID.to_string())
            .chain(store)
            .collect()
    } else {
        store
    }
}

/// Who started this program, going by its arguments. Chromium browsers pass
/// the extension's origin; Firefox passes the path of the registration file
/// and then the extension's id.
#[derive(Debug, PartialEq)]
pub enum Launch {
    /// Started by the user, or by anything that is not a browser.
    App,
    /// Started by a browser for our extension.
    Extension,
    /// Started by a browser for some other extension. Nothing is answered.
    Stranger,
}

pub fn launch(args: &[String]) -> Launch {
    if let Some(origin) = args.iter().find(|a| a.starts_with("chrome-extension://")) {
        let id = origin
            .trim_start_matches("chrome-extension://")
            .trim_end_matches('/');
        return if chrome_ids().iter().any(|known| known == id) {
            Launch::Extension
        } else {
            Launch::Stranger
        };
    }
    let registration = format!("{HOST_NAME}.json");
    if let Some(at) = args.iter().position(|a| {
        Path::new(a)
            .file_name()
            .is_some_and(|f| f == registration.as_str())
    }) {
        return if args.get(at + 1).is_some_and(|id| id == FIREFOX_ID) {
            Launch::Extension
        } else {
            Launch::Stranger
        };
    }
    Launch::App
}

/// The app's settings folder, where the desktop app keeps the list of local
/// servers the user allowed.
fn config_dir() -> Option<PathBuf> {
    let var = |name: &str| {
        std::env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(target_os = "macos") {
        var("HOME").map(|home| home.join("Library/Application Support"))
    } else if cfg!(windows) {
        var("APPDATA")
    } else {
        var("XDG_CONFIG_HOME").or_else(|| var("HOME").map(|home| home.join(".config")))
    };
    base.map(|base| base.join(APP_IDENTIFIER))
}

/// One argument of a command, by the name the page gave it. One that is
/// missing reads as null, which an optional argument takes.
fn arg<T: DeserializeOwned>(args: &mut Map<String, Value>, name: &str) -> Result<T, MailError> {
    serde_json::from_value(args.remove(name).unwrap_or(Value::Null))
        .map_err(|_| MailError::input(format!("The request's \"{name}\" is not valid")))
}

fn answer<T: serde::Serialize>(value: T) -> Result<Value, MailError> {
    serde_json::to_value(value).map_err(|e| MailError::new("engine", e.to_string()))
}

fn bytes(value: Vec<u8>) -> Result<Value, MailError> {
    Ok(json!({ "$bytes": base64::engine::general_purpose::STANDARD.encode(value) }))
}

/// Show a page in the user's browser, for a provider's sign-in.
fn open_in_browser(url: &str) -> Result<(), MailError> {
    // Only ever a provider's https sign-in page (oauth.rs builds it).
    if !url.starts_with("https://") && !cfg!(debug_assertions) {
        return Err(MailError::new("engine", "Could not open the browser"));
    }
    let mut command = if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    } else if cfg!(windows) {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| MailError::new("engine", format!("Could not open the browser: {e}")))
}

/// Run one command. The names and arguments are the desktop window's
/// (lib.rs `invoke_handler`), so the page asks both the same way.
pub(super) async fn dispatch(
    state: &MailState,
    notify: &watch::Notify,
    cmd: &str,
    mut args: Map<String, Value>,
) -> Result<Value, MailError> {
    // Each command's work is kept off this function's own frame (Box::pin):
    // together they are too large for a thread's stack.
    let a = &mut args;
    macro_rules! get {
        ($name:literal) => {
            arg(a, $name)?
        };
    }
    match cmd {
        "mail_enabled" => answer(true),
        // No dialog can be shown from here. The extension asks the user in
        // a window of its own and then sends "approve_local", which a page
        // cannot send (extension/entrypoints/background.ts). Servers allowed
        // in the desktop app are read at start (`serve`).
        "mail_allow_local" | "dav_use_moved" => answer(false),
        "approve_local" => {
            let (host, port): (String, u16) = (get!("host"), get!("port"));
            answer(local_hosts::approve_refused(&host, port))
        }
        "mail_forget_local" => {
            let (host, port): (String, u16) = (get!("host"), get!("port"));
            local_hosts::forget_kept(&host, port);
            answer(())
        }
        "mail_autoconfig" => answer(Box::pin(state.mail_autoconfig(get!("email"))).await?),
        "mail_route" => answer(Box::pin(state.mail_route(get!("email"))).await?),
        "mail_diagnose" => answer(Box::pin(state.mail_diagnose(get!("target"))).await?),
        "oauth_providers" => answer(oauth::available()),
        "oauth_sign_in" => answer(
            Box::pin(state.oauth_sign_in(
                get!("provider"),
                arg::<Option<Vec<String>>>(a, "access")?.unwrap_or_default(),
                open_in_browser,
            ))
            .await?,
        ),
        "oauth_refresh" => {
            answer(Box::pin(state.oauth_refresh(get!("provider"), get!("refreshToken"))).await?)
        }
        "mail_test" => answer(Box::pin(state.mail_test(get!("imap"))).await?),
        "mail_open" => answer(Box::pin(state.mail_open(get!("imap"))).await?),
        "mail_close" => answer(Box::pin(state.mail_close(get!("handle"))).await?),
        "mail_watch" => answer(Box::pin(state.mail_watch(notify.clone(), get!("handle"))).await?),
        "mail_reconnect" => answer(Box::pin(state.mail_reconnect(notify.clone())).await?),
        "imap_folders" => answer(Box::pin(state.imap_folders(get!("handle"))).await?),
        "imap_all_uids" => {
            answer(Box::pin(state.imap_all_uids(get!("handle"), get!("folder"))).await?)
        }
        "imap_status" => answer(Box::pin(state.imap_status(get!("handle"), get!("folder"))).await?),
        "imap_rows" => answer(
            Box::pin(state.imap_rows(get!("handle"), get!("folder"), get!("page"), get!("limit")))
                .await?,
        ),
        "imap_rows_for" => answer(
            Box::pin(state.imap_rows_for(get!("handle"), get!("folder"), get!("uids"))).await?,
        ),
        "imap_header_fields" => answer(
            Box::pin(state.imap_header_fields(
                get!("handle"),
                get!("folder"),
                get!("uids"),
                get!("names"),
            ))
            .await?,
        ),
        "imap_search" => answer(
            Box::pin(state.imap_search(get!("handle"), get!("folder"), get!("query"))).await?,
        ),
        "imap_storage" => answer(Box::pin(state.imap_storage(get!("handle"))).await?),
        "imap_changes" => answer(
            Box::pin(state.imap_changes(get!("handle"), get!("folder"), get!("since"))).await?,
        ),
        "imap_row" => answer(
            Box::pin(state.imap_row(
                get!("handle"),
                get!("folder"),
                get!("uid"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_raw" => bytes(
            Box::pin(state.imap_raw(
                get!("handle"),
                get!("folder"),
                get!("uid"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_message" => bytes(
            Box::pin(state.imap_message(
                get!("handle"),
                get!("folder"),
                get!("uid"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_part" => bytes(
            Box::pin(state.imap_part(
                get!("handle"),
                get!("folder"),
                get!("uid"),
                get!("section"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_delete" => answer(
            Box::pin(state.imap_delete(
                get!("handle"),
                get!("folder"),
                get!("uid"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_store_many" => answer(
            Box::pin(state.imap_store_many(
                get!("handle"),
                get!("folder"),
                get!("uids"),
                get!("add"),
                get!("remove"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_move_many" => answer(
            Box::pin(state.imap_move_many(
                get!("handle"),
                get!("folder"),
                get!("uids"),
                get!("destination"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_delete_many" => answer(
            Box::pin(state.imap_delete_many(
                get!("handle"),
                get!("folder"),
                get!("uids"),
                get!("uidValidity"),
            ))
            .await?,
        ),
        "imap_append" => answer(
            Box::pin(state.imap_append(
                get!("handle"),
                get!("folder"),
                get!("flags"),
                get!("message"),
                arg::<Option<i64>>(a, "received")?,
            ))
            .await?,
        ),
        "imap_create_folder" => {
            answer(Box::pin(state.imap_create_folder(get!("handle"), get!("path"))).await?)
        }
        "imap_rename_folder" => answer(
            Box::pin(state.imap_rename_folder(get!("handle"), get!("from"), get!("to"))).await?,
        ),
        "imap_delete_folder" => {
            answer(Box::pin(state.imap_delete_folder(get!("handle"), get!("path"))).await?)
        }
        "sieve_list" => answer(Box::pin(state.sieve_list(get!("handle"))).await?),
        "sieve_read" => answer(Box::pin(state.sieve_read(get!("handle"), get!("name"))).await?),
        "sieve_save" => answer(
            Box::pin(state.sieve_save(
                get!("handle"),
                get!("name"),
                get!("content"),
                get!("activate"),
            ))
            .await?,
        ),
        "sieve_delete" => answer(Box::pin(state.sieve_delete(get!("handle"), get!("name"))).await?),
        "smtp_test" => answer(Box::pin(state.smtp_test(get!("smtp"))).await?),
        "smtp_open" => answer(Box::pin(state.smtp_open(get!("smtp"))).await?),
        "smtp_close" => answer(Box::pin(state.smtp_close(get!("handle"))).await?),
        "smtp_send" => answer(
            Box::pin(state.smtp_send(
                get!("handle"),
                get!("from"),
                get!("recipients"),
                get!("message"),
            ))
            .await?,
        ),
        "dav_autoconfig" => answer(Box::pin(state.dav_autoconfig(get!("email"))).await?),
        "dav_test" => answer(Box::pin(state.dav_test(get!("dav"))).await?),
        "dav_open" => answer(Box::pin(state.dav_open(get!("dav"), get!("kind"))).await?),
        "dav_close" => answer(Box::pin(state.dav_close(get!("handle"))).await?),
        "dav_collections" => {
            answer(Box::pin(state.dav_collections(get!("handle"), get!("kind"))).await?)
        }
        "dav_changes" => answer(
            Box::pin(state.dav_changes(get!("handle"), get!("kind"), get!("href"), get!("token")))
                .await?,
        ),
        "dav_get" => answer(
            Box::pin(state.dav_get(
                get!("handle"),
                get!("kind"),
                get!("collection"),
                get!("hrefs"),
            ))
            .await?,
        ),
        "dav_put" => answer(
            Box::pin(state.dav_put(
                get!("handle"),
                get!("kind"),
                get!("href"),
                get!("data"),
                get!("etag"),
            ))
            .await?,
        ),
        "dav_delete" => answer(
            Box::pin(state.dav_delete(get!("handle"), get!("kind"), get!("href"), get!("etag")))
                .await?,
        ),
        "dav_create_calendar" => answer(
            Box::pin(state.dav_create_calendar(
                get!("handle"),
                get!("href"),
                get!("name"),
                get!("color"),
            ))
            .await?,
        ),
        "dav_create_address_book" => answer(
            Box::pin(state.dav_create_address_book(get!("handle"), get!("href"), get!("name")))
                .await?,
        ),
        "dav_delete_collection" => answer(
            Box::pin(state.dav_delete_collection(get!("handle"), get!("kind"), get!("href")))
                .await?,
        ),
        "dav_set_property" => answer(
            Box::pin(state.dav_set_property(
                get!("handle"),
                get!("kind"),
                get!("href"),
                get!("property"),
                get!("value"),
            ))
            .await?,
        ),
        _ => Err(MailError::new("engine", "That is not a mail command")),
    }
}

/// One message as the browser reads it: its length, then its bytes.
fn frame(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + 4);
    out.extend_from_slice(&(message.len() as u32).to_ne_bytes());
    out.extend_from_slice(message);
    out
}

/// An answer as the messages it is sent in: itself when it is short, else
/// its text in parts for the extension to join.
fn messages(id: &Value, answer: &Value) -> Vec<Vec<u8>> {
    let text = answer.to_string();
    if text.len() <= PART {
        return vec![frame(text.as_bytes())];
    }
    let mut cuts = vec![0];
    while cuts[cuts.len() - 1] < text.len() {
        let mut next = (cuts[cuts.len() - 1] + PART).min(text.len());
        // Never inside a character.
        while !text.is_char_boundary(next) {
            next -= 1;
        }
        cuts.push(next);
    }
    let of = cuts.len() - 1;
    cuts.windows(2)
        .enumerate()
        .map(|(part, cut)| {
            let piece = json!({ "id": id, "part": part, "of": of, "data": &text[cut[0]..cut[1]] });
            frame(piece.to_string().as_bytes())
        })
        .collect()
}

fn read_request(input: &mut impl Read) -> Option<Vec<u8>> {
    let mut length = [0u8; 4];
    input.read_exact(&mut length).ok()?;
    let length = u32::from_ne_bytes(length) as usize;
    if length > MAX_REQUEST {
        return None;
    }
    let mut message = vec![0u8; length];
    input.read_exact(&mut message).ok()?;
    Some(message)
}

/// The work of one of the peer's own commands.
pub type OwnAnswer =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send>>;

/// What differs between the programs on the other end.
pub struct Peer {
    /// The folder the list of local servers the user allowed is in.
    pub settings: Option<PathBuf>,
    /// Whether a server the user allows is added to that list. The terminal
    /// client asks the user itself and keeps the answer; the extension reads
    /// the desktop app's list and leaves it alone.
    pub keeps_local_servers: bool,
    /// A command of the peer's own, answered in place of a mail command.
    /// Hands the arguments back for a name that is not one.
    pub own: fn(&str, Map<String, Value>) -> Result<OwnAnswer, Map<String, Value>>,
}

impl Peer {
    /// The browser extension: the desktop app's settings, nothing of its own.
    pub fn extension() -> Self {
        Self {
            settings: config_dir(),
            keeps_local_servers: false,
            own: |_, args| Err(args),
        }
    }
}

/// Answer the peer until it goes away. Never returns to the caller's
/// window code: the process ends with the conversation.
pub fn serve(peer: Peer) -> ! {
    let local_servers = peer
        .settings
        .as_ref()
        .map(|dir| dir.join(local_hosts::FILE_NAME));
    match local_servers {
        Some(path) if peer.keeps_local_servers => local_hosts::keep_in(path),
        path => local_hosts::load_from(path.as_deref()),
    }
    let own = peer.own;
    let state = Arc::new(MailState::default());
    // One thread writes, so a browser that reads slowly holds up no command
    // and no inbox watcher, only the answers behind it.
    let (to_writer, frames) = std::sync::mpsc::channel::<Vec<Vec<u8>>>();
    std::thread::spawn(move || {
        let mut out = std::io::stdout().lock();
        for batch in frames {
            for frame in batch {
                // The browser is gone: nothing left to do here.
                if out.write_all(&frame).and_then(|()| out.flush()).is_err() {
                    std::process::exit(0);
                }
            }
        }
    });
    let to_writer = Arc::new(StdMutex::new(to_writer));
    let send = move |frames: Vec<Vec<u8>>| {
        let _ = to_writer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(frames);
    };
    let notify: watch::Notify = {
        let send = send.clone();
        Arc::new(move |changed| {
            let news = json!({ "event": watch::CHANGED_EVENT, "payload": changed });
            send(vec![frame(news.to_string().as_bytes())]);
        })
    };
    // No more than this many commands at once: the next request is not read
    // until one of them is done, so a page cannot pile up requests (each may
    // be a whole message) faster than they are answered.
    let running = Arc::new(tokio::sync::Semaphore::new(MAX_RUNNING));

    let mut input = std::io::stdin().lock();
    while let Some(message) = read_request(&mut input) {
        let Ok(Value::Object(mut request)) = serde_json::from_slice::<Value>(&message) else {
            continue;
        };
        drop(message);
        let id = request.remove("id").unwrap_or(Value::Null);
        let cmd = match request.remove("cmd") {
            Some(Value::String(cmd)) => cmd,
            _ => continue,
        };
        let args = match request.remove("args") {
            Some(Value::Object(args)) => args,
            _ => Map::new(),
        };
        let Ok(permit) = crate::mail::rt::block_on(running.clone().acquire_owned()) else {
            break;
        };
        let (state, notify, send) = (state.clone(), notify.clone(), send.clone());
        // Each command on its own, as in the desktop window: a download does
        // not hold up a list.
        crate::mail::rt::spawn(async move {
            let _permit = permit;
            let work = crate::mail::rt::spawn(async move {
                match own(&cmd, args) {
                    Ok(answer) => answer.await,
                    Err(args) => dispatch(&state, &notify, &cmd, args).await,
                }
            });
            let reply = match work.await {
                Ok(Ok(result)) => json!({ "id": id, "ok": true, "result": result }),
                Ok(Err(error)) => json!({ "id": id, "ok": false, "error": error }),
                // The command broke off. The page still gets an answer, so
                // it does not wait for ever.
                Err(_) => json!({ "id": id, "ok": false, "error":
                    MailError::new("engine", "The mail engine could not finish that") }),
            };
            send(messages(&id, &reply));
        });
    }
    std::process::exit(0);
}

/// Where each browser looks for a host's registration, under the user's
/// home folder, and whether it is a Firefox (which names extensions its own
/// way). A browser that is not installed has no such folder and is skipped.
#[cfg(not(windows))]
const BROWSERS: &[(&str, bool)] = if cfg!(target_os = "macos") {
    &[
        ("Library/Application Support/Google/Chrome", false),
        ("Library/Application Support/Google/Chrome Beta", false),
        (
            "Library/Application Support/Google/Chrome for Testing",
            false,
        ),
        ("Library/Application Support/Chromium", false),
        ("Library/Application Support/Microsoft Edge", false),
        (
            "Library/Application Support/BraveSoftware/Brave-Browser",
            false,
        ),
        ("Library/Application Support/Vivaldi", false),
        ("Library/Application Support/Arc/User Data", false),
        ("Library/Application Support/Mozilla", true),
    ]
} else {
    &[
        (".config/google-chrome", false),
        (".config/google-chrome-beta", false),
        (".config/chromium", false),
        (".config/microsoft-edge", false),
        (".config/BraveSoftware/Brave-Browser", false),
        (".config/vivaldi", false),
        (".mozilla", true),
    ]
};

/// The registration a browser reads: where the program is and which
/// extensions may start it.
fn registration(program: &Path, firefox: bool) -> String {
    let mut out = json!({
        "name": HOST_NAME,
        "description": "Forward Email mail engine",
        "path": program.to_string_lossy(),
        "type": "stdio",
    });
    if firefox {
        out["allowed_extensions"] = json!([FIREFOX_ID]);
    } else {
        out["allowed_origins"] = json!(chrome_ids()
            .iter()
            .map(|id| format!("chrome-extension://{id}/"))
            .collect::<Vec<_>>());
    }
    serde_json::to_string_pretty(&out).unwrap_or_default()
}

fn write_if_changed(path: &Path, text: &str) -> std::io::Result<()> {
    if std::fs::read_to_string(path).is_ok_and(|now| now == text) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, text)
}

/// Tell the browsers on this computer where the host is: this very program.
/// Done each time the desktop app starts, so moving or updating the app
/// keeps the extension working. Only the user's own settings are written,
/// and only for browsers that are installed. Returns the registrations
/// written or already in place.
#[cfg(not(windows))]
pub fn register(program: &Path) -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Vec::new();
    };
    register_under(&home, program)
}

#[cfg(not(windows))]
fn register_under(home: &Path, program: &Path) -> Vec<PathBuf> {
    let mut done = Vec::new();
    for (folder, firefox) in BROWSERS {
        let browser = home.join(folder);
        if !browser.is_dir() {
            continue;
        }
        let hosts = if *firefox && !cfg!(target_os = "macos") {
            "native-messaging-hosts"
        } else {
            "NativeMessagingHosts"
        };
        let path = browser.join(hosts).join(format!("{HOST_NAME}.json"));
        match write_if_changed(&path, &registration(program, *firefox)) {
            Ok(()) => done.push(path),
            Err(err) => log::warn!("[mail-host] could not register with {folder}: {err}"),
        }
    }
    done
}

/// Without it a console program started by the app, which has no console of
/// its own, opens one on screen for as long as it runs.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// On Windows a browser finds the registration through the registry: a key
/// under the user's own settings that names the file.
#[cfg(windows)]
pub fn register(program: &Path) -> Vec<PathBuf> {
    let Some(dir) = config_dir() else {
        return Vec::new();
    };
    let mut done = Vec::new();
    for (key, file, firefox) in [
        (r"Software\Google\Chrome", "chromium", false),
        (r"Software\Chromium", "chromium", false),
        (r"Software\Microsoft\Edge", "chromium", false),
        (r"Software\BraveSoftware\Brave-Browser", "chromium", false),
        (r"Software\Mozilla", "firefox", true),
    ] {
        // Each in a folder of its own, under the one name `launch` knows:
        // Firefox passes this path when it starts the host.
        let path = dir
            .join("browser-extension")
            .join(file)
            .join(format!("{HOST_NAME}.json"));
        if let Err(err) = write_if_changed(&path, &registration(program, firefox)) {
            log::warn!("[mail-host] could not write the registration: {err}");
            continue;
        }
        let key = format!(r"HKCU\{key}\NativeMessagingHosts\{HOST_NAME}");
        use std::os::windows::process::CommandExt;
        let added = std::process::Command::new("reg")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["add", &key, "/ve", "/t", "REG_SZ", "/d"])
            .arg(&path)
            .arg("/f")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        match added {
            Ok(status) if status.success() => done.push(path),
            _ => log::warn!("[mail-host] could not register under {key}"),
        }
    }
    done
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn only_a_browser_starting_it_for_our_extension_gets_the_host() {
        let ours = format!("chrome-extension://{CHROME_DEV_ID}/");
        assert_eq!(launch(&args(&["app", &ours])), Launch::Extension);
        // Windows adds the window it was started from.
        assert_eq!(
            launch(&args(&["app", &ours, "--parent-window=0"])),
            Launch::Extension
        );
        assert_eq!(
            launch(&args(&[
                "app",
                "/home/ada/.mozilla/native-messaging-hosts/net.forwardemail.mail.json",
                FIREFOX_ID
            ])),
            Launch::Extension
        );
        // On Windows the registration is in a folder per browser family.
        assert_eq!(
            launch(&args(&[
                "app",
                r"C:\Users\ada\AppData\Roaming\net.forwardemail.mail\browser-extension\firefox\net.forwardemail.mail.json",
                FIREFOX_ID
            ])),
            if cfg!(windows) {
                Launch::Extension
            } else {
                Launch::App
            }
        );
        // Another extension gets nothing, and no window either.
        assert_eq!(
            launch(&args(&[
                "app",
                "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"
            ])),
            Launch::Stranger
        );
        assert_eq!(
            launch(&args(&[
                "app",
                "/x/net.forwardemail.mail.json",
                "someone@else.example"
            ])),
            Launch::Stranger
        );
        // Started by the user: the app as always.
        assert_eq!(launch(&args(&["app"])), Launch::App);
        assert_eq!(launch(&args(&["app", "--minimized"])), Launch::App);
        assert_eq!(
            launch(&args(&["app", "mailto:ada@example.com"])),
            Launch::App
        );
    }

    #[test]
    fn a_release_given_the_stores_ids_answers_only_to_those() {
        let store = "abcdefghijklmnopabcdefghijklmnop";
        // No store id yet, or a debug build: the development id works.
        assert_eq!(ids_from(None, false), [CHROME_DEV_ID]);
        assert_eq!(ids_from(Some(""), false), [CHROME_DEV_ID]);
        assert_eq!(ids_from(Some(store), true), [CHROME_DEV_ID, store]);
        // A release with the store's id: that one only. The development
        // id is public, and anyone can load an extension under it.
        assert_eq!(ids_from(Some(store), false), [store]);
        assert_eq!(
            ids_from(Some(&format!(" {store} , not-an-id,*")), false),
            [store]
        );
    }

    #[test]
    fn a_long_answer_is_cut_into_parts_that_join_back_to_it() {
        let read = |frame: &[u8]| -> Value {
            let length = u32::from_ne_bytes(frame[..4].try_into().unwrap()) as usize;
            assert_eq!(length, frame.len() - 4);
            // The browsers' limit for a message from a host.
            assert!(length < 1024 * 1024, "{length}");
            serde_json::from_slice(&frame[4..]).unwrap()
        };
        let short = json!({ "id": 1, "ok": true, "result": "hello" });
        let sent = messages(&json!(1), &short);
        assert_eq!(sent.len(), 1);
        assert_eq!(read(&sent[0]), short);

        // Text that is all quote marks and letters of several bytes: the
        // worst case for a part's size, and for where it may be cut.
        let long = json!({ "id": 2, "ok": true, "result": "\"é€😀".repeat(200_000) });
        let sent = messages(&json!(2), &long);
        assert!(sent.len() > 3);
        let mut joined = String::new();
        for (at, frame) in sent.iter().enumerate() {
            let part = read(frame);
            assert_eq!(part["id"], 2);
            assert_eq!(part["part"], at);
            assert_eq!(part["of"], sent.len());
            joined.push_str(part["data"].as_str().unwrap());
        }
        assert_eq!(serde_json::from_str::<Value>(&joined).unwrap(), long);
    }

    #[test]
    fn a_request_is_read_by_its_length_and_an_oversized_one_ends_the_talk() {
        let mut two = frame(br#"{"id":1}"#);
        two.extend(frame(br#"{"id":2}"#));
        let mut input = &two[..];
        assert_eq!(read_request(&mut input).unwrap(), br#"{"id":1}"#);
        assert_eq!(read_request(&mut input).unwrap(), br#"{"id":2}"#);
        assert!(read_request(&mut input).is_none());

        let huge = ((MAX_REQUEST + 1) as u32).to_ne_bytes();
        assert!(read_request(&mut &huge[..]).is_none());
        // Cut off in the middle.
        let mut cut = frame(b"0123456789");
        cut.truncate(8);
        assert!(read_request(&mut &cut[..]).is_none());
    }

    #[tokio::test]
    async fn commands_take_the_arguments_the_page_sends_and_refuse_what_is_not_one() {
        let state = MailState::default();
        let notify: watch::Notify = Arc::new(|_| {});
        let run = |cmd: &'static str, args: Value| {
            let (state, notify) = (&state, &notify);
            async move {
                let Value::Object(args) = args else {
                    panic!("arguments are an object")
                };
                dispatch(state, notify, cmd, args).await
            }
        };

        assert_eq!(run("mail_enabled", json!({})).await.unwrap(), json!(true));
        // No dialog here, so nothing on the local network is allowed.
        assert_eq!(
            run(
                "mail_allow_local",
                json!({ "host": "127.0.0.1", "port": 993 })
            )
            .await
            .unwrap(),
            json!(false)
        );
        // Only a server the engine has just refused can be allowed.
        assert_eq!(
            run("approve_local", json!({ "host": "127.0.0.1", "port": 9 }))
                .await
                .unwrap(),
            json!(false)
        );
        let unknown = run("shell", json!({ "run": "id" })).await.unwrap_err();
        assert_eq!(unknown.kind, "engine");
        // The engine's own checks answer, as in the desktop window.
        let no_address = run("mail_route", json!({ "email": "nobody" }))
            .await
            .unwrap_err();
        assert_eq!(no_address.kind, "input");
        let missing = run("mail_route", json!({})).await.unwrap_err();
        assert_eq!(missing.kind, "input");
        let no_handle = run(
            "imap_rows",
            json!({ "handle": "mail-0-0", "folder": "INBOX", "page": 1, "limit": 50 }),
        )
        .await
        .unwrap_err();
        assert_eq!(no_handle.kind, "handle");
        // An optional argument may be left out; a wrong one is refused.
        let no_handle = run(
            "imap_row",
            json!({ "handle": "mail-0-0", "folder": "INBOX", "uid": 7 }),
        )
        .await
        .unwrap_err();
        assert_eq!(no_handle.kind, "handle");
        let wrong = run(
            "imap_row",
            json!({ "handle": "mail-0-0", "folder": "INBOX", "uid": "seven" }),
        )
        .await
        .unwrap_err();
        assert_eq!(wrong.kind, "input");
        // The page cannot switch the local network block off here either.
        let local = run(
            "mail_test",
            json!({ "imap": {
                "host": "127.0.0.1", "port": 9, "security": "tls",
                "username": "u", "password": "p", "allowLocal": true
            }}),
        )
        .await
        .unwrap_err();
        assert_eq!(local.kind, "local");
        // Now that it was tried and refused, the user's yes allows it: that
        // server and port, and no other port on the same machine.
        assert_eq!(
            run("approve_local", json!({ "host": "127.0.0.1", "port": 10 }))
                .await
                .unwrap(),
            json!(false)
        );
        assert_eq!(
            run("approve_local", json!({ "host": "127.0.0.1", "port": 9 }))
                .await
                .unwrap(),
            json!(true)
        );
        let reached = run(
            "mail_test",
            json!({ "imap": {
                "host": "127.0.0.1", "port": 9, "security": "tls",
                "username": "u", "password": "p"
            }}),
        )
        .await
        .unwrap_err();
        assert_ne!(reached.kind, "local");
    }

    #[cfg(not(windows))]
    #[test]
    fn registers_with_the_browsers_that_are_installed_and_no_others() {
        let home = std::env::temp_dir().join(format!("fe-host-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let chrome = BROWSERS.iter().find(|(_, firefox)| !firefox).unwrap().0;
        let firefox = BROWSERS.iter().find(|(_, firefox)| *firefox).unwrap().0;
        std::fs::create_dir_all(home.join(chrome)).unwrap();
        std::fs::create_dir_all(home.join(firefox)).unwrap();

        let program = Path::new("/Applications/Forward Email.app/Contents/MacOS/forwardemail");
        let done = register_under(&home, program);
        assert_eq!(done.len(), 2, "{done:?}");
        for path in &done {
            let text = std::fs::read_to_string(path).unwrap();
            let read: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(read["name"], HOST_NAME);
            assert_eq!(read["type"], "stdio");
            assert_eq!(read["path"], program.to_str().unwrap());
            if path.starts_with(home.join(firefox)) {
                assert_eq!(read["allowed_extensions"], json!([FIREFOX_ID]));
                assert!(read.get("allowed_origins").is_none());
            } else {
                let origins = read["allowed_origins"].as_array().unwrap();
                assert!(origins.contains(&json!(format!("chrome-extension://{CHROME_DEV_ID}/"))));
                // Never every extension.
                assert!(origins.iter().all(|o| !o.as_str().unwrap().contains('*')));
            }
        }
        // Nothing was made for a browser that is not there.
        assert!(BROWSERS
            .iter()
            .filter(|(folder, _)| *folder != chrome && *folder != firefox)
            .all(|(folder, _)| !home.join(folder).exists()));
        // The app moved: the registration follows it.
        let moved = Path::new("/opt/forwardemail/forwardemail");
        register_under(&home, moved);
        let text = std::fs::read_to_string(&done[0]).unwrap();
        assert!(text.contains("/opt/forwardemail/forwardemail"));
        let _ = std::fs::remove_dir_all(&home);
    }
}
