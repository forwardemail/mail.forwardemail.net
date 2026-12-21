//! The engine program as the terminal client uses it: started as a process,
//! spoken to over its standard input and output.
//!
//! The first tests need nothing but the program. The ones marked `ignore`
//! sign in to a real IMAP and SMTP server on this machine (ImapKit,
//! scripts/mail-test-server.mjs); `pnpm test:engine` starts it and runs them.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

use serde_json::{json, Value};

const PROGRAM: &str = env!("CARGO_BIN_EXE_forwardemail-engine");
const USER: &str = "testuser";
const PASSWORD: &str = "testpass";

/// A folder of its own for a test's settings, removed when the test ends.
struct Settings(PathBuf);

impl Settings {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("fe-engine-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn local_servers(&self) -> Value {
        std::fs::read_to_string(self.0.join("local-mail-servers.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null)
    }
}

impl Drop for Settings {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The running program, and everything it wrote, message by message.
struct Engine {
    child: Child,
    input: ChildStdin,
    messages: Receiver<Value>,
    /// News that came while an answer was waited for.
    news: Vec<Value>,
    /// Every byte of text the program sent, to look for what must not be there.
    said: String,
    next: u64,
}

impl Engine {
    fn start(settings: &Path) -> Self {
        let mut child = Command::new(PROGRAM)
            .arg("--settings")
            .arg(settings)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the engine starts");
        let input = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap();
        let (to_test, messages) = channel();
        std::thread::spawn(move || loop {
            let mut length = [0u8; 4];
            if output.read_exact(&mut length).is_err() {
                return;
            }
            let mut message = vec![0u8; u32::from_ne_bytes(length) as usize];
            if output.read_exact(&mut message).is_err() {
                return;
            }
            let message: Value = serde_json::from_slice(&message).expect("JSON");
            if to_test.send(message).is_err() {
                return;
            }
        });
        Self {
            child,
            input,
            messages,
            news: Vec::new(),
            said: String::new(),
            next: 1,
        }
    }

    fn send(&mut self, cmd: &str, args: Value) -> u64 {
        let id = self.next;
        self.next += 1;
        let message = json!({ "id": id, "cmd": cmd, "args": args }).to_string();
        self.input
            .write_all(&(message.len() as u32).to_ne_bytes())
            .unwrap();
        self.input.write_all(message.as_bytes()).unwrap();
        self.input.flush().unwrap();
        id
    }

    fn next_message(&mut self, wait: Duration) -> Option<Value> {
        let message = self.messages.recv_timeout(wait).ok()?;
        self.said.push_str(&message.to_string());
        Some(message)
    }

    /// The answer to `id`, with a long one's parts joined.
    fn answer(&mut self, id: u64) -> Value {
        let mut parts: Vec<String> = Vec::new();
        loop {
            let message = self
                .next_message(Duration::from_secs(60))
                .unwrap_or_else(|| panic!("no answer to {id}"));
            if message.get("event").is_some() {
                self.news.push(message);
                continue;
            }
            assert_eq!(message["id"], id, "an answer to another command");
            let Some(of) = message["of"].as_u64() else {
                return message;
            };
            assert_eq!(message["part"], parts.len() as u64);
            parts.push(message["data"].as_str().unwrap().to_string());
            if parts.len() as u64 == of {
                return serde_json::from_str(&parts.concat()).expect("the parts join to JSON");
            }
        }
    }

    fn call(&mut self, cmd: &str, args: Value) -> Value {
        let id = self.send(cmd, args);
        self.answer(id)
    }

    /// The result of a command that must work.
    fn ok(&mut self, cmd: &str, args: Value) -> Value {
        let answer = self.call(cmd, args);
        assert_eq!(answer["ok"], true, "{cmd} failed: {answer}");
        answer["result"].clone()
    }

    /// The kind of error a command must fail with, and the error.
    fn error(&mut self, cmd: &str, args: Value) -> Value {
        let answer = self.call(cmd, args);
        assert_eq!(answer["ok"], false, "{cmd} worked: {answer}");
        answer["error"].clone()
    }

    /// News named `event`, already heard or coming within `wait`.
    fn hear(&mut self, event: &str, wait: Duration) -> Option<Value> {
        if let Some(at) = self.news.iter().position(|news| news["event"] == event) {
            return Some(self.news.remove(at));
        }
        let until = std::time::Instant::now() + wait;
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            let message = self.next_message(left)?;
            if message["event"] == event {
                return Some(message);
            }
        }
        None
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A port on this machine that nothing listens on.
fn closed_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

fn imap(port: u16, password: &str) -> Value {
    json!({
        "host": "127.0.0.1", "port": port, "security": "tls",
        "username": USER, "password": password,
    })
}

#[test]
fn says_its_version_and_refuses_to_run_without_a_client() {
    let version = Command::new(PROGRAM).arg("--version").output().unwrap();
    assert!(version.status.success());
    let text = String::from_utf8(version.stdout).unwrap();
    // (a Windows checkout may have \r\n line ends)
    let app = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../Cargo.toml"))
        .unwrap()
        .replace("\r\n", "\n");
    assert!(
        app.contains(&format!("\nversion = \"{}\"\n", text.trim())),
        "{text:?} is not the app's version"
    );

    // Started by hand, with nothing to talk to: it says what it is and stops.
    let bare = Command::new(PROGRAM).stdin(Stdio::null()).output().unwrap();
    assert_eq!(bare.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&bare.stderr).contains("forwardemail"));
    assert!(bare.stdout.is_empty());
}

#[test]
fn answers_each_command_by_its_id_and_refuses_what_is_not_one() {
    let settings = Settings::new("commands");
    let mut engine = Engine::start(&settings.0);

    assert_eq!(engine.ok("mail_enabled", json!({})), json!(true));
    let unknown = engine.error("shell", json!({ "run": "id" }));
    assert_eq!(unknown["kind"], "engine");
    // The engine's own checks answer, as in the desktop window.
    assert_eq!(engine.error("mail_route", json!({}))["kind"], "input");
    assert_eq!(
        engine.error(
            "imap_rows",
            json!({ "handle": "mail-0-0", "folder": "INBOX", "page": 1, "limit": 50 })
        )["kind"],
        "handle"
    );

    // Several at once: each answer names its command, in whatever order.
    let ids: Vec<u64> = (0..8)
        .map(|_| engine.send("mail_enabled", json!({})))
        .collect();
    let mut answered: Vec<u64> = (0..8)
        .map(|_| {
            let message = engine.next_message(Duration::from_secs(30)).unwrap();
            assert_eq!(message["result"], true);
            message["id"].as_u64().unwrap()
        })
        .collect();
    answered.sort_unstable();
    assert_eq!(answered, ids);

    // A message that is not a command is passed over, and the next is answered.
    let junk = b"not json";
    engine
        .input
        .write_all(&(junk.len() as u32).to_ne_bytes())
        .unwrap();
    engine.input.write_all(junk).unwrap();
    assert_eq!(engine.ok("mail_enabled", json!({})), json!(true));
}

#[test]
fn ends_when_the_client_goes_away() {
    let settings = Settings::new("ends");
    let mut engine = Engine::start(&settings.0);
    assert_eq!(engine.ok("mail_enabled", json!({})), json!(true));
    // The client closed its end (it quit, or was killed).
    drop(std::mem::replace(
        &mut engine.input,
        Command::new(PROGRAM)
            .arg("--version")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
            .stdin
            .take()
            .unwrap(),
    ));
    let until = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(status) = engine.child.try_wait().unwrap() {
            assert!(status.success(), "{status}");
            break;
        }
        assert!(std::time::Instant::now() < until, "the engine kept running");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_server_on_this_computer_is_refused_until_the_user_allows_it_and_that_is_kept() {
    let settings = Settings::new("local");
    let port = closed_port();
    let mut engine = Engine::start(&settings.0);

    // Nothing was tried yet, so nothing can be allowed.
    assert_eq!(
        engine.ok(
            "approve_local",
            json!({ "host": "127.0.0.1", "port": port })
        ),
        json!(false)
    );
    let refused = engine.error("mail_test", json!({ "imap": imap(port, PASSWORD) }));
    assert_eq!(refused["kind"], "local", "{refused}");
    assert_eq!(refused["host"], "127.0.0.1");
    assert_eq!(refused["port"], port);
    // The engine has no dialog of its own: the client asks the user.
    assert_eq!(
        engine.ok(
            "mail_allow_local",
            json!({ "host": "127.0.0.1", "port": port })
        ),
        json!(false)
    );
    // Only that port.
    assert_eq!(
        engine.ok(
            "approve_local",
            json!({ "host": "127.0.0.1", "port": port + 1 })
        ),
        json!(false)
    );
    assert_eq!(
        engine.ok(
            "approve_local",
            json!({ "host": "127.0.0.1", "port": port })
        ),
        json!(true)
    );
    let reached = engine.error("mail_test", json!({ "imap": imap(port, PASSWORD) }));
    assert_ne!(reached["kind"], "local", "{reached}");
    assert_eq!(
        settings.local_servers(),
        json!([{ "host": "127.0.0.1", "port": port }])
    );
    drop(engine);

    // The next start has it, without asking again.
    let mut engine = Engine::start(&settings.0);
    let reached = engine.error("mail_test", json!({ "imap": imap(port, PASSWORD) }));
    assert_ne!(reached["kind"], "local", "{reached}");
    // Taking it back is kept too.
    engine.ok(
        "mail_forget_local",
        json!({ "host": "127.0.0.1", "port": port }),
    );
    assert_eq!(settings.local_servers(), json!([]));
    let refused = engine.error("mail_test", json!({ "imap": imap(port, PASSWORD) }));
    assert_eq!(refused["kind"], "local");
    // No password came back in anything the engine said.
    assert!(!engine.said.contains(PASSWORD));
}

#[test]
fn the_key_for_saved_data_is_kept_by_the_system_or_the_engine_says_it_cannot() {
    let settings = Settings::new("key");
    let mut engine = Engine::start(&settings.0);
    // A key that is none is refused before the store is asked.
    assert_eq!(
        engine.error("device_key_set", json!({ "value": "" }))["kind"],
        "input"
    );
    // This machine may have no credential store (a CI runner without a
    // desktop session). Either way the engine answers, and says which.
    let answer = engine.call("device_key_get", json!({}));
    if answer["ok"] == true {
        assert!(answer["result"].is_null() || answer["result"].is_string());
    } else {
        assert_eq!(answer["error"]["kind"], "keychain", "{answer}");
    }
}

fn port(name: &str) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or_else(|| panic!("{name} is not set. Run these with: pnpm test:engine"))
}

/// Sign in to the test server as the terminal client does: allow the local
/// server, then trust its certificate by the fingerprint the engine reports.
fn sign_in(engine: &mut Engine, imap_port: u16) -> (String, String) {
    let refused = engine.error("mail_test", json!({ "imap": imap(imap_port, PASSWORD) }));
    assert_eq!(refused["kind"], "local", "{refused}");
    assert_eq!(
        engine.ok(
            "approve_local",
            json!({ "host": "127.0.0.1", "port": imap_port })
        ),
        json!(true)
    );
    // The server's certificate is its own, which no system trusts.
    let untrusted = engine.error("mail_test", json!({ "imap": imap(imap_port, PASSWORD) }));
    assert_eq!(untrusted["kind"], "cert", "{untrusted}");
    let fingerprint = untrusted["fingerprint"].as_str().unwrap().to_string();
    let mut settings = imap(imap_port, PASSWORD);
    settings["trustedCert"] = json!(fingerprint);
    engine.ok("mail_test", json!({ "imap": settings.clone() }));
    let handle = engine.ok("mail_open", json!({ "imap": settings }));
    (handle.as_str().unwrap().to_string(), fingerprint)
}

#[test]
#[ignore = "needs the test mail server: pnpm test:engine"]
fn signs_in_lists_reads_and_changes_mail_over_its_input_and_output() {
    let settings = Settings::new("mail");
    let mut engine = Engine::start(&settings.0);
    let imap_port = port("MAIL_TEST_IMAP_TLS_PORT");

    // A wrong password is the server's refusal, told apart from the rest.
    {
        let refused = engine.error("mail_test", json!({ "imap": imap(imap_port, "wrong") }));
        assert_eq!(refused["kind"], "local");
        engine.ok(
            "approve_local",
            json!({ "host": "127.0.0.1", "port": imap_port }),
        );
        let untrusted = engine.error("mail_test", json!({ "imap": imap(imap_port, "wrong") }));
        let mut wrong = imap(imap_port, "wrong");
        wrong["trustedCert"] = untrusted["fingerprint"].clone();
        assert_eq!(
            engine.error("mail_test", json!({ "imap": wrong }))["kind"],
            "auth"
        );
        engine.ok(
            "mail_forget_local",
            json!({ "host": "127.0.0.1", "port": imap_port }),
        );
    }

    let (handle, _) = sign_in(&mut engine, imap_port);
    let folders = engine.ok("imap_folders", json!({ "handle": handle }));
    let names: Vec<&str> = folders
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|folder| folder["path"].as_str())
        .collect();
    for expected in ["INBOX", "Sent", "Trash", "Archive"] {
        assert!(names.contains(&expected), "{names:?}");
    }

    let page = engine.ok(
        "imap_rows",
        json!({ "handle": handle, "folder": "INBOX", "page": 1, "limit": 50 }),
    );
    let rows = page["rows"].as_array().unwrap();
    assert!(rows.len() >= 3, "{page}");
    let validity = page["uidValidity"].clone();
    // The report with its 2 MB attachment: bytes, in an answer long enough
    // to come in parts.
    use base64::Engine as _;
    let report = rows
        .iter()
        .find(|row| {
            let header = base64::engine::general_purpose::STANDARD
                .decode(row["header"].as_str().unwrap_or(""))
                .unwrap_or_default();
            String::from_utf8_lossy(&header).contains("Quarterly report")
        })
        .expect("the report");
    let uid = report["uid"].clone();
    let message = engine.ok(
        "imap_raw",
        json!({ "handle": handle, "folder": "INBOX", "uid": uid, "uidValidity": validity }),
    );
    let bytes = message["$bytes"].as_str().expect("bytes as base64");
    assert!(bytes.len() > 2 * 1024 * 1024, "{}", bytes.len());

    // Flag it, find it, move it, delete it.
    engine.ok(
        "imap_store_many",
        json!({
            "handle": handle, "folder": "INBOX", "uids": [uid],
            "add": ["\\Flagged"], "remove": [], "uidValidity": validity,
        }),
    );
    let again = engine.ok(
        "imap_rows_for",
        json!({ "handle": handle, "folder": "INBOX", "uids": [uid] }),
    );
    assert!(
        again.to_string().contains("\\\\Flagged"),
        "the flag was not stored: {again}"
    );
    engine.ok(
        "imap_move_many",
        json!({
            "handle": handle, "folder": "INBOX", "uids": [uid],
            "destination": "Archive", "uidValidity": validity,
        }),
    );
    let archive = engine.ok(
        "imap_rows",
        json!({ "handle": handle, "folder": "Archive", "page": 1, "limit": 50 }),
    );
    let moved = archive["rows"].as_array().unwrap();
    assert_eq!(moved.len(), 1, "{archive}");
    engine.ok(
        "imap_delete_many",
        json!({
            "handle": handle, "folder": "Archive", "uids": [moved[0]["uid"]],
            "uidValidity": archive["uidValidity"],
        }),
    );
    let archive = engine.ok(
        "imap_rows",
        json!({ "handle": handle, "folder": "Archive", "page": 1, "limit": 50 }),
    );
    assert_eq!(archive["rows"].as_array().unwrap().len(), 0, "{archive}");

    engine.ok("mail_close", json!({ "handle": handle }));
    assert_eq!(
        engine.error("imap_folders", json!({ "handle": handle }))["kind"],
        "handle"
    );
    // No command returned the password.
    assert!(!engine.said.contains(PASSWORD));
}

#[test]
#[ignore = "needs the test mail server: pnpm test:engine"]
fn sends_a_message_and_says_when_new_mail_arrives() {
    use base64::Engine as _;
    let settings = Settings::new("news");
    let mut engine = Engine::start(&settings.0);
    let imap_port = port("MAIL_TEST_IMAP_TLS_PORT");
    let smtp_port = port("MAIL_TEST_SMTP_PORT");

    let (handle, fingerprint) = sign_in(&mut engine, imap_port);
    engine.ok("mail_watch", json!({ "handle": handle }));

    let smtp = json!({
        "host": "127.0.0.1", "port": smtp_port, "security": "starttls",
        "username": USER, "password": PASSWORD, "trustedCert": fingerprint,
    });
    let refused = engine.error("smtp_test", json!({ "smtp": smtp.clone() }));
    assert_eq!(refused["kind"], "local", "{refused}");
    engine.ok(
        "approve_local",
        json!({ "host": "127.0.0.1", "port": smtp_port }),
    );
    let sender = engine.ok("smtp_open", json!({ "smtp": smtp }));
    let message = "From: testuser@example.org\r\nTo: testuser@example.org\r\n\
                   Subject: Sent over standard input\r\n\
                   Message-ID: <stdio.1@example.org>\r\n\r\nHello.\r\n";
    engine.ok(
        "smtp_send",
        json!({
            "handle": sender,
            "from": "testuser@example.org",
            "recipients": ["testuser@example.org"],
            "message": base64::engine::general_purpose::STANDARD.encode(message),
        }),
    );

    // The test server delivers what it is sent to the inbox, and the engine,
    // parked on the inbox, says so without being asked.
    let news = engine
        .hear("mail:changed", Duration::from_secs(60))
        .expect("news of the new message");
    assert_eq!(news["payload"]["handle"], handle);
    assert_eq!(news["payload"]["folder"], "INBOX");
    let page = engine.ok(
        "imap_rows",
        json!({ "handle": handle, "folder": "INBOX", "page": 1, "limit": 50 }),
    );
    let newest = &page["rows"][0];
    let header = base64::engine::general_purpose::STANDARD
        .decode(newest["header"].as_str().unwrap())
        .unwrap();
    assert!(
        String::from_utf8_lossy(&header).contains("Sent over standard input"),
        "{page}"
    );
    assert!(!engine.said.contains(PASSWORD));
}
