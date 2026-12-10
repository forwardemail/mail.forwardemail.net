//! Servers on this computer or the local network that the user allowed.
//!
//! The mail commands refuse addresses on this machine or the local network
//! (net.rs), so a hostile page that reached them could not use the app to
//! probe the user's network. A server the user runs there, such as Dovecot
//! on a home server or Proton Mail Bridge on 127.0.0.1, is allowed by name
//! once the user agrees in a native dialog. The list lives here and in a
//! file next to the app's other settings; nothing the page sends can add to
//! it without that dialog.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const FILE: &str = "local-mail-servers.json";
/// After "Don't Allow", the same host is not asked about again for this
/// long, so a page cannot keep the dialog coming back.
const DECLINED_FOR: Duration = Duration::from_secs(120);

fn approved() -> &'static RwLock<HashSet<String>> {
    static APPROVED: OnceLock<RwLock<HashSet<String>>> = OnceLock::new();
    APPROVED.get_or_init(|| RwLock::new(HashSet::new()))
}

fn declined() -> &'static std::sync::Mutex<HashMap<String, Instant>> {
    static DECLINED: OnceLock<std::sync::Mutex<HashMap<String, Instant>>> = OnceLock::new();
    DECLINED.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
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

pub fn is_approved(host: &str) -> bool {
    approved()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&normalize(host))
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    match app.path().app_config_dir() {
        Ok(dir) => Some(dir.join(FILE)),
        Err(err) => {
            log::warn!("local mail servers file unavailable: {err}");
            None
        }
    }
}

fn read(path: &Path) -> HashSet<String> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
        .unwrap_or_default()
        .iter()
        .map(|h| normalize(h))
        .filter(|h| super::net::valid_host(h))
        .collect()
}

fn write(path: &Path, hosts: &HashSet<String>) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut list: Vec<&String> = hosts.iter().collect();
    list.sort();
    let text = serde_json::to_string_pretty(&list).map_err(std::io::Error::other)?;
    std::fs::write(path, text)
}

fn save(app: &AppHandle) {
    let Some(path) = path(app) else { return };
    let hosts = approved().read().unwrap_or_else(|e| e.into_inner()).clone();
    // Not saved means asked again after a restart, which is the safe side
    if let Err(err) = write(&path, &hosts) {
        log::warn!("could not save local mail servers: {err}");
    }
}

/// Read the saved list at startup, before the page can ask for anything.
pub fn load(app: &AppHandle) {
    #[allow(unused_mut)]
    let mut hosts = path(app).map(|p| read(&p)).unwrap_or_default();
    // The webview end-to-end tests run their mail servers on this machine and
    // cannot click the native dialog. Only a debug build reads this, and it
    // is never saved.
    #[cfg(debug_assertions)]
    if let Ok(list) = std::env::var("FE_E2E_LOCAL_MAIL_HOSTS") {
        hosts.extend(
            list.split(',')
                .map(normalize)
                .filter(|h| super::net::valid_host(h)),
        );
    }
    *approved().write().unwrap_or_else(|e| e.into_inner()) = hosts;
}

/// Ask the user whether the app may connect to `host` on this computer or
/// the local network. Returns whether it may.
pub async fn ask(app: &AppHandle, host: &str) -> bool {
    let host = normalize(host);
    if is_approved(&host) {
        return true;
    }
    let _one_at_a_time = asking().lock().await;
    // Answered while this call waited for the dialog before it
    if is_approved(&host) {
        return true;
    }
    {
        let mut declined = declined().lock().unwrap_or_else(|e| e.into_inner());
        declined.retain(|_, at| at.elapsed() < DECLINED_FOR);
        if declined.contains_key(&host) {
            return false;
        }
    }
    let dialog = app
        .dialog()
        .message(format!(
            "\u{201c}{host}\u{201d} is on this computer or your local network.\n\n\
             Forward Email does not connect to servers there unless you allow it, \
             so a web page cannot use the app to reach devices on your network.\n\n\
             Only allow this if you set up a mail, calendar or contacts server at \
             this address."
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
            .insert(host, Instant::now());
        return false;
    }
    approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(host);
    save(app);
    true
}

/// Stop allowing `host`. Needs no dialog: it only takes access away.
pub fn forget(app: &AppHandle, host: &str) {
    let removed = approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&normalize(host));
    if removed {
        save(app);
    }
}

/// Allow a host without the dialog, for tests elsewhere in the engine.
#[cfg(test)]
pub fn approve_for_tests(host: &str) {
    approved()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(normalize(host));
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
        let hosts: HashSet<String> = ["nas.home.arpa".into(), "127.0.0.1".into()].into();
        write(&path, &hosts).unwrap();
        assert_eq!(read(&path), hosts);

        std::fs::write(&path, r#"["NAS.home.arpa", "bad host!", ""]"#).unwrap();
        assert_eq!(read(&path), HashSet::from(["nas.home.arpa".to_string()]));

        std::fs::write(&path, "not json").unwrap();
        assert!(read(&path).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
