//! Servers on this computer or the local network that the user allowed.
//!
//! The mail commands refuse addresses on this machine or the local network
//! (net.rs), so a hostile page that reached them could not use the app to
//! probe the user's network. A server the user runs there, such as Dovecot
//! on a home server or Proton Mail Bridge on 127.0.0.1, is allowed by name
//! and port once the user agrees in a native dialog. Only that port: allowing
//! Bridge on 127.0.0.1:1143 must not open every other service on the
//! computer to the page. The list lives here and in a file next to the app's
//! other settings; nothing the page sends can add to it without that dialog.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

#[cfg(not(standalone_engine))]
use tauri::{AppHandle, Manager};
#[cfg(not(standalone_engine))]
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const FILE: &str = "local-mail-servers.json";
/// After "Don't Allow", the same host is not asked about again for this
/// long, so a page cannot keep the dialog coming back.
const DECLINED_FOR: Duration = Duration::from_secs(120);
/// The dialog is only shown for a server the engine refused this recently,
/// so the page cannot put up a dialog for an address nothing tried to reach.
const REFUSED_FOR: Duration = Duration::from_secs(120);

/// One allowed server: a host in the form `normalize` gives, and a port.
#[derive(
    Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
pub struct Server {
    pub host: String,
    pub port: u16,
}

impl Server {
    pub fn new(host: &str, port: u16) -> Self {
        Self {
            host: normalize(host),
            port,
        }
    }
}

impl fmt::Display for Server {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.host.contains(':') {
            write!(f, "[{}]:{}", self.host, self.port)
        } else {
            write!(f, "{}:{}", self.host, self.port)
        }
    }
}

fn approved() -> &'static RwLock<HashSet<Server>> {
    static APPROVED: OnceLock<RwLock<HashSet<Server>>> = OnceLock::new();
    APPROVED.get_or_init(|| RwLock::new(HashSet::new()))
}

/// Hosts allowed on every port. Only the webview end-to-end tests fill this,
/// in a debug build, because their test servers take whatever ports are free.
fn any_port() -> &'static RwLock<HashSet<String>> {
    static ANY_PORT: OnceLock<RwLock<HashSet<String>>> = OnceLock::new();
    ANY_PORT.get_or_init(|| RwLock::new(HashSet::new()))
}

fn declined() -> &'static std::sync::Mutex<HashMap<Server, Instant>> {
    static DECLINED: OnceLock<std::sync::Mutex<HashMap<Server, Instant>>> = OnceLock::new();
    DECLINED.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn refused() -> &'static std::sync::Mutex<HashMap<Server, Instant>> {
    static REFUSED: OnceLock<std::sync::Mutex<HashMap<Server, Instant>>> = OnceLock::new();
    REFUSED.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Called by net.rs when it refuses a local server, so the user can then be
/// asked about that one.
pub fn note_refused(host: &str, port: u16) {
    let mut refused = refused().lock().unwrap_or_else(|e| e.into_inner());
    refused.retain(|_, at| at.elapsed() < REFUSED_FOR);
    refused.insert(Server::new(host, port), Instant::now());
}

fn was_refused(server: &Server) -> bool {
    refused()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(server)
        .is_some_and(|at| at.elapsed() < REFUSED_FOR)
}

/// One dialog at a time.
fn asking() -> &'static tokio::sync::Mutex<()> {
    static ASKING: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    ASKING.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// The form a host is kept in: lower case, without a trailing dot or the
/// brackets around an IPv6 address.
pub fn normalize(host: &str) -> String {
    let host = host.trim().trim_end_matches('.');
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    host.to_ascii_lowercase()
}

pub fn is_approved(host: &str, port: u16) -> bool {
    let server = Server::new(host, port);
    approved()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&server)
        || any_port()
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&server.host)
}

#[cfg(not(standalone_engine))]
fn path(app: &AppHandle) -> Option<PathBuf> {
    match app.path().app_config_dir() {
        Ok(dir) => Some(dir.join(FILE)),
        Err(err) => {
            log::warn!("local mail servers file unavailable: {err}");
            None
        }
    }
}

/// Entries that are not a valid host and port are dropped, which includes
/// the bare host names an earlier build saved: those servers are asked
/// about again, once, with their port.
fn read(path: &Path) -> HashSet<Server> {
    let Some(list) = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<serde_json::Value>>(&text).ok())
    else {
        return HashSet::new();
    };
    list.into_iter()
        .filter_map(|entry| serde_json::from_value::<Server>(entry).ok())
        .map(|s| Server::new(&s.host, s.port))
        .filter(|s| s.port != 0 && super::net::valid_host(&s.host))
        .collect()
}

fn write(path: &Path, servers: &HashSet<Server>) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut list: Vec<&Server> = servers.iter().collect();
    list.sort();
    let text = serde_json::to_string_pretty(&list).map_err(std::io::Error::other)?;
    std::fs::write(path, text)
}

#[cfg(not(standalone_engine))]
fn save(app: &AppHandle) {
    let Some(path) = path(app) else { return };
    save_to(&path);
}

fn save_to(path: &Path) {
    let servers = approved().read().unwrap_or_else(|e| e.into_inner()).clone();
    // Not saved means asked again after a restart, which is the safe side
    if let Err(err) = write(path, &servers) {
        log::warn!("could not save local mail servers: {err}");
    }
}

/// Where the terminal client's engine keeps the list (`keep_in`). The
/// browser extension's host has none: it reads the desktop app's list and
/// leaves the file to the app.
#[cfg(any(desktop, standalone_engine))]
static KEPT_IN: OnceLock<PathBuf> = OnceLock::new();

/// Read the saved list from `path`, and save there what the user allows or
/// takes back from now on. For the terminal client's engine, whose client
/// asks the user itself, as the desktop window does.
#[cfg(any(desktop, standalone_engine))]
pub fn keep_in(path: PathBuf) {
    load_from(Some(&path));
    let _ = KEPT_IN.set(path);
}

/// Stop allowing `host` on `port` in the list `keep_in` named. Without one
/// there is nothing to take back that outlasts this process.
#[cfg(any(desktop, standalone_engine))]
pub fn forget_kept(host: &str, port: u16) {
    let Some(path) = KEPT_IN.get() else { return };
    let removed = approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&Server::new(host, port));
    if removed {
        save_to(path);
    }
}

/// Read the saved list at startup, before the page can ask for anything.
#[cfg(not(standalone_engine))]
pub fn load(app: &AppHandle) {
    load_from(path(app).as_deref());
}

/// The same, from the file itself. The browser extension's host has no app
/// to ask where the file is, and reads the list the desktop app saved.
pub fn load_from(path: Option<&Path>) {
    let servers = path.map(read).unwrap_or_default();
    *approved().write().unwrap_or_else(|e| e.into_inner()) = servers;
    LOADED.store(true, std::sync::atomic::Ordering::Relaxed);
    // The webview end-to-end tests run their mail servers on this machine and
    // cannot click the native dialog. Only a debug build reads this, and it
    // is never saved.
    #[cfg(debug_assertions)]
    if let Ok(list) = std::env::var("FE_E2E_LOCAL_MAIL_HOSTS") {
        *any_port().write().unwrap_or_else(|e| e.into_inner()) = list
            .split(',')
            .map(normalize)
            .filter(|h| super::net::valid_host(h))
            .collect();
    }
}

/// The same, unless this process has read the list already. For a look at
/// the inbox the phone starts with no app running (background.rs): inside a
/// running app the list is there, and reading the file again could only
/// lose what the user allowed since.
#[cfg(any(mobile, test))]
pub fn load_once_from(path: &Path) {
    if !LOADED.load(std::sync::atomic::Ordering::Relaxed) {
        load_from(Some(path));
    }
}

static LOADED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Allow a server the engine has just refused, for as long as this process
/// runs. For the browser extension's host, which has no window to ask in:
/// the extension asks the user in a window of its own and then says so
/// (host.rs). The terminal client does the same in the terminal. As with the dialog, only a server that was really tried can
/// be allowed, and only on that port.
#[cfg(any(desktop, standalone_engine))]
pub fn approve_refused(host: &str, port: u16) -> bool {
    let server = Server::new(host, port);
    if port == 0 || !super::net::valid_host(&server.host) || !was_refused(&server) {
        return false;
    }
    approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(server);
    // (the terminal client's engine keeps it for the next start)
    if let Some(path) = KEPT_IN.get() {
        save_to(path);
    }
    true
}

/// The name of the file the allowed servers are saved in.
pub const FILE_NAME: &str = FILE;

/// Ask the user whether the app may connect to `host` on `port`, on this
/// computer or the local network. Returns whether it may.
#[cfg(not(standalone_engine))]
pub async fn ask(app: &AppHandle, host: &str, port: u16) -> bool {
    let server = Server::new(host, port);
    if is_approved(&server.host, port) {
        return true;
    }
    let _one_at_a_time = asking().lock().await;
    // Answered while this call waited for the dialog before it
    if is_approved(&server.host, port) {
        return true;
    }
    if !was_refused(&server) {
        log::warn!("[local] not asking about a server nothing tried to reach");
        return false;
    }
    {
        let mut declined = declined().lock().unwrap_or_else(|e| e.into_inner());
        declined.retain(|_, at| at.elapsed() < DECLINED_FOR);
        if declined.contains_key(&server) {
            return false;
        }
    }
    let dialog = app
        .dialog()
        .message(format!(
            "\u{201c}{server}\u{201d} is on this computer or your local network.\n\n\
             Forward Email does not connect to servers there unless you allow it, \
             so a web page cannot use the app to reach devices on your network.\n\n\
             Only allow this if you set up a mail, calendar or contacts server at \
             this address and port. Other services there stay blocked."
        ))
        .title("Connect to a server on your network?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Allow".into(),
            "Don't Allow".into(),
        ));
    // The dialog waits for the user; keep that off the async workers.
    let agreed = tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .unwrap_or(false);
    if !agreed {
        declined()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(server, Instant::now());
        return false;
    }
    approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(server);
    save(app);
    true
}

/// Stop allowing `host` on `port`. Needs no dialog: it only takes access away.
#[cfg(not(standalone_engine))]
pub fn forget(app: &AppHandle, host: &str, port: u16) {
    let removed = approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&Server::new(host, port));
    if removed {
        save(app);
    }
}

/// Allow a server without the dialog, for tests elsewhere in the engine.
#[cfg(test)]
pub fn approve_for_tests(host: &str, port: u16) {
    approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(Server::new(host, port));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_kept_in_one_form() {
        assert_eq!(normalize("Mail.Home.Arpa."), "mail.home.arpa");
        assert_eq!(normalize(" 127.0.0.1 "), "127.0.0.1");
        assert_eq!(normalize("[::1]"), "::1");
    }

    #[test]
    fn the_saved_list_is_read_back_and_bad_entries_are_dropped() {
        let dir = std::env::temp_dir().join(format!("fe-local-hosts-{}", std::process::id()));
        let path = dir.join(FILE);
        let servers: HashSet<Server> = [
            Server::new("nas.home.arpa", 993),
            Server::new("127.0.0.1", 1143),
            Server::new("::1", 5232),
        ]
        .into();
        write(&path, &servers).unwrap();
        assert_eq!(read(&path), servers);

        std::fs::write(
            &path,
            r#"[{"host":"NAS.home.arpa","port":993},
                {"host":"bad host!","port":993},
                {"host":"nas.home.arpa","port":0},
                {"host":"nas.home.arpa"},
                "127.0.0.1"]"#,
        )
        .unwrap();
        // The bare name is what an earlier build saved: asked about again.
        assert_eq!(
            read(&path),
            HashSet::from([Server::new("nas.home.arpa", 993)])
        );

        std::fs::write(&path, "not json").unwrap();
        assert!(read(&path).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn allowing_a_server_allows_only_its_port() {
        // (a host no other test allows, since the list is shared)
        approve_for_tests("bridge.home.arpa", 1143);
        assert!(is_approved("Bridge.Home.Arpa.", 1143));
        assert!(!is_approved("bridge.home.arpa", 6379));
        assert!(!is_approved("bridge.home.arpa", 1025));
    }

    #[test]
    fn only_a_server_just_refused_can_be_asked_about() {
        let asked = Server::new("printer.home.arpa", 9100);
        assert!(!was_refused(&asked));
        note_refused("Printer.Home.Arpa", 9100);
        assert!(was_refused(&asked));
        assert!(!was_refused(&Server::new("printer.home.arpa", 80)));
    }

    #[test]
    fn a_server_is_named_with_its_port_in_the_dialog() {
        assert_eq!(
            Server::new("NAS.home.arpa", 993).to_string(),
            "nas.home.arpa:993"
        );
        assert_eq!(Server::new("[::1]", 1143).to_string(), "[::1]:1143");
    }
}
