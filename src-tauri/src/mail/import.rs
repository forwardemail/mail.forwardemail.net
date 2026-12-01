//! Server settings from a Thunderbird profile on this computer, to fill the
//! sign-in form.
//!
//! Thunderbird keeps its accounts in each profile's prefs.js as
//! `user_pref("mail.server.server2.hostname", "imap.example.com");` lines.
//! Only the settings are read: address, servers, ports, security and
//! usernames. Saved passwords live in other files (logins.json, key4.db),
//! which are never opened. Nothing read here leaves the computer.
//!
//! Apple Mail keeps its accounts where macOS only lets an app read with Full
//! Disk Access, so it is not offered.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;

/// A prefs.js larger than this is not read.
const MAX_PREFS_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PROFILES: usize = 20;

#[derive(Serialize, Debug, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub host: String,
    pub port: u16,
    /// "tls" or "starttls"
    pub security: &'static str,
    pub username: String,
}

#[derive(Serialize, Debug, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub email: String,
    pub name: Option<String>,
    pub imap: Server,
    pub smtp: Option<Server>,
}

/// `user_pref("key", value);` lines, values unquoted. Anything else is skipped.
fn prefs(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let Some(rest) = line.trim().strip_prefix("user_pref(\"") else {
            continue;
        };
        let Some((key, rest)) = rest.split_once("\",") else {
            continue;
        };
        let Some(value) = rest.trim().strip_suffix(");") else {
            continue;
        };
        let value = value.trim();
        let value = match value.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
            Some(quoted) => quoted.replace("\\\"", "\"").replace("\\\\", "\\"),
            None => value.to_string(),
        };
        out.insert(key.to_string(), value);
    }
    out
}

/// Thunderbird's socketType / try_ssl: 3 is TLS from the start, 2 is
/// STARTTLS. 0 (no encryption) is offered as STARTTLS: this app never signs
/// in without TLS, and the server may well offer it.
fn security_of(code: Option<&String>) -> &'static str {
    if code.map(String::as_str) == Some("3") {
        "tls"
    } else {
        "starttls"
    }
}

fn port(value: Option<&String>, default: u16) -> u16 {
    value
        .and_then(|v| v.parse().ok())
        .filter(|p| *p > 0)
        .unwrap_or(default)
}

/// The IMAP accounts in one profile's prefs.js.
pub fn accounts_in(text: &str) -> Vec<Imported> {
    let p = prefs(text);
    let get = |key: String| p.get(&key);
    let accounts = get("mail.accountmanager.accounts".into())
        .map(|list| {
            list.split(',')
                .map(str::trim)
                .map(String::from)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let default_smtp = get("mail.smtp.defaultserver".into()).cloned();
    let mut out = Vec::new();
    for account in accounts {
        let Some(server) = get(format!("mail.account.{account}.server")) else {
            continue;
        };
        let srv = |field: &str| get(format!("mail.server.{server}.{field}"));
        if srv("type").map(String::as_str) != Some("imap") {
            continue;
        }
        let Some(host) = srv("hostname").cloned() else {
            continue;
        };
        let security = security_of(srv("socketType"));
        let imap = Server {
            port: port(srv("port"), if security == "tls" { 993 } else { 143 }),
            host,
            security,
            username: srv("userName").cloned().unwrap_or_default(),
        };
        let identity = get(format!("mail.account.{account}.identities"))
            .and_then(|ids| ids.split(',').next().map(|s| s.trim().to_string()));
        let ident = |field: &str| {
            identity
                .as_ref()
                .and_then(|id| get(format!("mail.identity.{id}.{field}")))
        };
        let Some(email) = ident("useremail").cloned().filter(|e| e.contains('@')) else {
            continue;
        };
        let smtp_id = ident("smtpServer")
            .cloned()
            .or_else(|| default_smtp.clone());
        let smtp = smtp_id.and_then(|id| {
            let field = |f: &str| get(format!("mail.smtpserver.{id}.{f}"));
            let host = field("hostname")?.clone();
            let security = security_of(field("try_ssl"));
            Some(Server {
                port: port(field("port"), if security == "tls" { 465 } else { 587 }),
                host,
                security,
                username: field("username").cloned().unwrap_or_default(),
            })
        });
        out.push(Imported {
            email,
            name: ident("fullName").cloned().filter(|n| !n.is_empty()),
            imap,
            smtp,
        });
    }
    out
}

/// Where Thunderbird keeps profiles.ini on this system.
fn thunderbird_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        if let Some(home) = &home {
            roots.push(home.join("Library/Thunderbird"));
        }
    } else if cfg!(target_os = "windows") {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            roots.push(PathBuf::from(app_data).join("Thunderbird"));
        }
    } else if let Some(home) = &home {
        roots.push(home.join(".thunderbird"));
        // Flatpak and Snap builds keep their own.
        roots.push(home.join(".var/app/org.mozilla.Thunderbird/.thunderbird"));
        roots.push(home.join("snap/thunderbird/common/.thunderbird"));
    }
    roots
}

/// Profile folders named in a profiles.ini.
fn profile_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(ini) = std::fs::read_to_string(root.join("profiles.ini")) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    let mut path: Option<String> = None;
    let mut relative = true;
    let flush = |path: &mut Option<String>, relative: bool, dirs: &mut Vec<PathBuf>| {
        if let Some(p) = path.take() {
            let p = p.replace('\\', std::path::MAIN_SEPARATOR_STR);
            let dir = if relative {
                root.join(&p)
            } else {
                PathBuf::from(&p)
            };
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    };
    for line in ini.lines().map(str::trim) {
        if line.starts_with('[') {
            flush(&mut path, relative, &mut dirs);
            relative = true;
        } else if let Some(value) = line.strip_prefix("Path=") {
            path = Some(value.to_string());
        } else if let Some(value) = line.strip_prefix("IsRelative=") {
            relative = value != "0";
        }
    }
    flush(&mut path, relative, &mut dirs);
    dirs.truncate(MAX_PROFILES);
    dirs
}

/// Every IMAP account in every Thunderbird profile found, each address once.
pub fn thunderbird() -> Vec<Imported> {
    let mut out: Vec<Imported> = Vec::new();
    for root in thunderbird_roots() {
        for dir in profile_dirs(&root) {
            let file = dir.join("prefs.js");
            let small = std::fs::metadata(&file)
                .map(|m| m.len() <= MAX_PREFS_BYTES)
                .unwrap_or(false);
            if !small {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&file) else {
                continue;
            };
            for account in accounts_in(&text) {
                if !out
                    .iter()
                    .any(|a| a.email.eq_ignore_ascii_case(&account.email))
                {
                    out.push(account);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREFS: &str = r#"// Mozilla User Preferences
user_pref("mail.accountmanager.accounts", "account1,account2,account3");
user_pref("mail.account.account1.server", "server1");
user_pref("mail.account.account1.identities", "id1");
user_pref("mail.server.server1.type", "imap");
user_pref("mail.server.server1.hostname", "imap.example.com");
user_pref("mail.server.server1.port", 993);
user_pref("mail.server.server1.socketType", 3);
user_pref("mail.server.server1.userName", "ada");
user_pref("mail.identity.id1.useremail", "ada@example.com");
user_pref("mail.identity.id1.fullName", "Ada \"The\" Lovelace");
user_pref("mail.identity.id1.smtpServer", "smtp2");
user_pref("mail.smtpserver.smtp2.hostname", "smtp.example.com");
user_pref("mail.smtpserver.smtp2.port", 587);
user_pref("mail.smtpserver.smtp2.try_ssl", 2);
user_pref("mail.smtpserver.smtp2.username", "ada");
user_pref("mail.account.account2.server", "server2");
user_pref("mail.server.server2.type", "none");
user_pref("mail.server.server2.hostname", "Local Folders");
user_pref("mail.account.account3.server", "server3");
user_pref("mail.account.account3.identities", "id3");
user_pref("mail.server.server3.type", "imap");
user_pref("mail.server.server3.hostname", "mail.home.example");
user_pref("mail.server.server3.socketType", 2);
user_pref("mail.identity.id3.useremail", "me@home.example");
user_pref("mail.smtp.defaultserver", "smtp9");
user_pref("signon.rememberSignons", true);
"#;

    #[test]
    fn reads_imap_accounts_and_their_sending_servers() {
        let found = accounts_in(PREFS);
        assert_eq!(found.len(), 2, "Local Folders is not an account");
        assert_eq!(
            found[0],
            Imported {
                email: "ada@example.com".into(),
                name: Some("Ada \"The\" Lovelace".into()),
                imap: Server {
                    host: "imap.example.com".into(),
                    port: 993,
                    security: "tls",
                    username: "ada".into(),
                },
                smtp: Some(Server {
                    host: "smtp.example.com".into(),
                    port: 587,
                    security: "starttls",
                    username: "ada".into(),
                }),
            }
        );
        // No port given: the usual one. A missing default sending server is none.
        assert_eq!(found[1].imap.port, 143);
        assert_eq!(found[1].smtp, None);
    }

    #[test]
    fn something_that_is_not_prefs_reads_as_no_accounts() {
        assert!(accounts_in("").is_empty());
        assert!(accounts_in("user_pref(\"mail.accountmanager.accounts\"").is_empty());
    }

    #[test]
    fn finds_relative_and_absolute_profiles() {
        let dir = std::env::temp_dir().join(format!("tb-import-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("profiles.ini"),
            "[General]\nStartWithLastProfile=1\n\n[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/abc.default\n\n[Profile1]\nIsRelative=0\nPath=/elsewhere/xyz\n",
        )
        .unwrap();
        let dirs = profile_dirs(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(
            dirs,
            vec![
                dir.join("Profiles/abc.default"),
                PathBuf::from("/elsewhere/xyz")
            ]
        );
    }
}
