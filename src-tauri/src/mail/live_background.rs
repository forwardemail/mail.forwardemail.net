//! Looking for new mail without the window (background.rs), against the
//! test server.

use std::time::Duration;

use serde_json::Value;

use super::super::background;
use super::{control, port, run, PASSWORD, USER};

/// The accounts as the app hands them over, for the test server. Its
/// certificate is its own, so it is trusted by fingerprint, and it is on
/// this computer, which the user would have had to allow.
async fn accounts(password: &str, preview: &str) -> String {
    let port = port("MAIL_TEST_IMAP_TLS_PORT");
    super::super::local_hosts::approve_for_tests("127.0.0.1", port);
    let print = super::super::net::connect_tls("127.0.0.1", port, true, None)
        .await
        .expect_err("an untrusted certificate is refused")
        .fingerprint
        .expect("the refusal names the certificate");
    serde_json::json!({
        "preview": preview,
        "accounts": [{
            "email": "testuser@example.org",
            "imap": {
                "host": "127.0.0.1",
                "port": port,
                "security": "tls",
                "username": USER,
                "password": password,
                "trustedCert": print,
            },
        }],
    })
    .to_string()
}

async fn arrives(raw: &str, flags: &[&str]) {
    let body = serde_json::json!({ "raw": raw, "flags": flags }).to_string();
    control("POST", "/v1/mailboxes/INBOX/messages", &body).await;
}

fn checked(config: &str, state: &str) -> Value {
    static RUN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1000);
    let run = RUN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    serde_json::from_str(&background::check_json(config, state, "", 20, run)).unwrap()
}

#[test]
#[ignore = "needs the test mail server: pnpm test:mail-engine"]
fn a_background_check_announces_new_unread_mail_once() {
    let config = run(async {
        control("POST", "/v1/reset", "{}").await;
        accounts(PASSWORD, "sender_subject").await
    });

    // The first look only notes how far the inbox goes: the two unread
    // messages already there are not news.
    let first = checked(&config, "");
    assert_eq!(first["failed"], serde_json::json!([]), "{first}");
    assert_eq!(first["looked"], 1);
    assert_eq!(first["mail"], serde_json::json!([]));
    let state = first["state"].to_string();
    assert_eq!(
        first["state"]["marks"]["testuser@example.org"]["uidNext"],
        4
    );

    // Nothing arrived: nothing to say, and nothing forgotten.
    let quiet = checked(&config, &state);
    assert_eq!(quiet["mail"], serde_json::json!([]));
    assert_eq!(quiet["state"].to_string(), state);

    // One unread message and one that was read elsewhere on the way in.
    run(async {
        arrives(
            "From: =?UTF-8?Q?Ren=C3=A9e_Dupont?= <renee@example.com>\r\nSubject: =?UTF-8?B?UsOpdW5pb24gZGVtYWlu?=\r\nMessage-ID: <bg.1@example.com>\r\n\r\nBonjour.\r\n",
            &[],
        )
        .await;
        arrives(
            "From: Bob <bob@example.com>\r\nSubject: Already read\r\nMessage-ID: <bg.2@example.com>\r\n\r\nHi.\r\n",
            &["\\Seen"],
        )
        .await;
    });
    let found = checked(&config, &state);
    assert_eq!(
        found["mail"],
        serde_json::json!([{
            "account": "testuser@example.org",
            "uid": 4,
            "title": "Renée Dupont",
            "body": "Réunion demain",
            "subtitle": "testuser@example.org",
        }]),
        "{found}"
    );
    assert_eq!(
        found["state"]["marks"]["testuser@example.org"]["uidNext"],
        6
    );

    // Announced once: the next look has nothing to add.
    let again = checked(&config, &found["state"].to_string());
    assert_eq!(again["mail"], serde_json::json!([]));

    // With the level that shows nothing, a new message has no sender.
    let hidden = run(async {
        arrives(
            "From: Bob <bob@example.com>\r\nSubject: Private\r\nMessage-ID: <bg.3@example.com>\r\n\r\nHi.\r\n",
            &[],
        )
        .await;
        accounts(PASSWORD, "none").await
    });
    let found = checked(&hidden, &again["state"].to_string());
    assert_eq!(found["mail"][0]["title"], "New email");
    assert_eq!(found["mail"][0]["body"], "");
    assert_eq!(found["mail"][0]["subtitle"], "");
}

#[test]
#[ignore = "needs the test mail server: pnpm test:mail-engine"]
fn a_refused_password_is_remembered_and_not_sent_again() {
    let wrong = run(async {
        control("POST", "/v1/reset", "{}").await;
        accounts("not the password", "none").await
    });
    let first = checked(&wrong, "");
    assert_eq!(first["failed"][0]["kind"], "auth", "{first}");
    assert!(first["state"]["refused"]["testuser@example.org"]["print"].is_string());

    // The same password again is refused here, without asking a server. The
    // account now points at a port nothing listens on: had a sign-in been
    // tried, it would have failed to connect, which is not "auth".
    let nowhere = wrong.replace(
        &format!("\"port\":{}", port("MAIL_TEST_IMAP_TLS_PORT")),
        "\"port\":9",
    );
    assert_ne!(nowhere, wrong);
    let second = checked(&nowhere, &first["state"].to_string());
    assert_eq!(second["failed"][0]["kind"], "auth", "{second}");
    // Without the note of the refusal, that sign-in is tried and fails otherwise.
    let tried = checked(&nowhere, "");
    assert_ne!(tried["failed"][0]["kind"], "auth", "{tried}");

    // The right password is tried, and clears nothing it should not.
    let right = run(accounts(PASSWORD, "none"));
    let third = checked(&right, &first["state"].to_string());
    assert_eq!(third["failed"], serde_json::json!([]), "{third}");
}

#[test]
#[ignore = "needs the test mail server: pnpm test:mail-engine"]
fn a_watch_says_what_arrives_while_it_is_parked_and_stops_when_told() {
    let config = run(async {
        control("POST", "/v1/reset", "{}").await;
        accounts(PASSWORD, "sender").await
    });
    let (said, heard) = std::sync::mpsc::channel::<Value>();
    let watching = std::thread::spawn(move || {
        background::watch_json(&config, "", "", 77, |event| {
            let _ = said.send(serde_json::from_str(&event).unwrap());
        })
    });

    // Its first look is reported as what to keep, with nothing announced.
    let first = heard.recv_timeout(Duration::from_secs(15)).unwrap();
    assert_eq!(
        first["state"]["marks"]["testuser@example.org"]["uidNext"],
        4
    );

    // Parked on the inbox; a message arrives.
    std::thread::sleep(Duration::from_millis(500));
    run(arrives(
        "From: Zoe <zoe@example.com>\r\nSubject: While you were away\r\nMessage-ID: <bg.4@example.com>\r\n\r\nHi.\r\n",
        &[],
    ));
    let mut mail = None;
    while mail.is_none() {
        let event = heard.recv_timeout(Duration::from_secs(15)).unwrap();
        if event["mail"].is_array() {
            mail = Some(event);
        } else {
            assert_eq!(
                event["state"]["marks"]["testuser@example.org"]["uidNext"],
                5
            );
        }
    }
    let mail = mail.unwrap();
    assert_eq!(mail["mail"][0]["title"], "Zoe");
    assert_eq!(mail["mail"][0]["body"], "");

    background::stop(77);
    assert_eq!(watching.join().unwrap(), "{}");
}

#[test]
#[ignore = "needs the test mail server: pnpm test:mail-engine"]
fn mail_found_before_a_check_was_cut_short_is_announced_by_the_next() {
    let config = run(async {
        control("POST", "/v1/reset", "{}").await;
        accounts(PASSWORD, "sender").await
    });
    let state = checked(&config, "")["state"].to_string();
    run(arrives(
        "From: Zoe <zoe@example.com>\r\nSubject: Hello\r\nMessage-ID: <bg.5@example.com>\r\n\r\nHi.\r\n",
        &[],
    ));

    // A second account, on a server that takes the connection and says
    // nothing: the first inbox is read long before the check is over.
    let silent = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let silent_port = silent.local_addr().unwrap().port();
    super::super::local_hosts::approve_for_tests("127.0.0.1", silent_port);
    let mut both: Value = serde_json::from_str(&config).unwrap();
    let mut slow = both["accounts"][0].clone();
    slow["email"] = "slow@example.org".into();
    slow["imap"]["port"] = silent_port.into();
    both["accounts"].as_array_mut().unwrap().push(slow);
    let both = both.to_string();

    let (cut_config, cut_state) = (both, state.clone());
    let cut =
        std::thread::spawn(move || background::check_json(&cut_config, &cut_state, "", 20, 78));
    std::thread::sleep(Duration::from_secs(3));
    background::stop(78);
    let cut: Value = serde_json::from_str(&cut.join().unwrap()).unwrap();
    assert_eq!(cut["mail"], serde_json::json!([]));
    assert_eq!(cut["looked"], 0);

    let next = checked(&config, &cut["state"].to_string());
    assert_eq!(next["mail"][0]["title"], "Zoe", "{next}");
}
