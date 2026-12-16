//! The engine against Forward Email's own servers, with an account of yours.
//!
//! Opt in only, and never on CI: these sign in with real credentials. Run
//! them with `pnpm test:forward-email`, which reads FE_LIVE_EMAIL and
//! FE_LIVE_PASSWORD (the alias and its generated password) and refuses to
//! run when CI is set. A plain `cargo test` skips them.
//!
//! They use the engine as the app does: the operating system's certificate
//! store, the real DNS lookups and the hosts Forward Email publishes. They
//! only read, except the send test, which runs only with FE_LIVE_WRITE=1. It
//! sends one message to the account itself and deletes it once it arrives.
//!
//! Nothing here prints the password or a message body.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::autoconfig::{self, Live};
use super::dav::{self, DavAuth, DavSettings, Kind};
use super::imap::{self, Auth, ImapSettings, SearchQuery, Security};
use super::smtp;

const IMAP_HOST: &str = "imap.forwardemail.net";
const SMTP_HOST: &str = "smtp.forwardemail.net";
const CALDAV: &str = "https://caldav.forwardemail.net";
const CARDDAV: &str = "https://carddav.forwardemail.net";

fn var(name: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| panic!("{name} is not set. Run these with: pnpm test:forward-email"))
}

fn email() -> String {
    var("FE_LIVE_EMAIL")
}

fn password() -> String {
    var("FE_LIVE_PASSWORD")
}

fn run<F: std::future::Future>(fut: F) -> F::Output {
    tauri::async_runtime::block_on(fut)
}

fn imap_settings() -> ImapSettings {
    ImapSettings {
        host: IMAP_HOST.into(),
        port: 993,
        security: Security::Tls,
        username: email(),
        password: password(),
        auth: Auth::Password,
        allow_local: false,
        trusted_cert: None,
    }
}

fn smtp_settings() -> smtp::SmtpSettings {
    ImapSettings {
        host: SMTP_HOST.into(),
        port: 465,
        ..imap_settings()
    }
}

fn dav_settings(url: &str) -> DavSettings {
    DavSettings {
        url: url.into(),
        username: email(),
        password: password(),
        auth: DavAuth::Password,
        trusted_cert: None,
        allow_local: false,
    }
}

/// An error, without anything that could hold the password.
fn fail(step: &str, error: super::MailError) -> ! {
    panic!("{step}: {} ({})", error.message, error.kind)
}

#[test]
#[ignore = "signs in to Forward Email; run with pnpm test:forward-email"]
fn the_lookups_suggest_forward_emails_servers() {
    run(async {
        let address = email();
        let found = autoconfig::find(&address, &Live::new())
            .await
            .expect("no mail settings were found for the address");
        let imap = found.imap.expect("no incoming server was suggested");
        assert_eq!(
            (imap.host.as_str(), imap.port, imap.security),
            (IMAP_HOST, 993, "tls")
        );
        let smtp = found.smtp.expect("no outgoing server was suggested");
        assert_eq!(smtp.host, SMTP_HOST);

        let dav = autoconfig::find_dav(&address, &Live::new())
            .await
            .expect("no calendar or contacts server was suggested");
        assert_eq!(
            dav.source, "provider",
            "the domain's MX should name Forward Email"
        );
        assert_eq!(dav.caldav.as_deref(), Some(CALDAV));
        assert_eq!(dav.carddav.as_deref(), Some(CARDDAV));
    });
}

#[test]
#[ignore = "signs in to Forward Email; run with pnpm test:forward-email"]
fn signs_in_to_imap_and_finds_the_usual_folders() {
    run(async {
        let mut session = imap::login(&imap_settings())
            .await
            .unwrap_or_else(|e| fail("IMAP sign-in", e));
        let folders = imap::folders(&mut session, &Default::default())
            .await
            .unwrap_or_else(|e| fail("listing folders", e));
        assert!(folders.iter().any(|f| f.path == "INBOX"), "no INBOX");
        for kind in ["sent", "drafts", "trash"] {
            assert!(
                folders.iter().any(|f| f.special_use == Some(kind)),
                "no folder is marked as {kind}"
            );
        }
        let rows = imap::rows(
            &mut session,
            "INBOX",
            1,
            10,
            &imap::ChangeCounter::default(),
        )
        .await
        .unwrap_or_else(|e| fail("reading the inbox", e));
        eprintln!(
            "{} folders; the inbox's first page has {} messages",
            folders.len(),
            rows.rows.len()
        );
        let _ = session.logout().await;
    });
}

#[test]
#[ignore = "signs in to Forward Email; run with pnpm test:forward-email"]
fn signs_in_to_smtp_without_sending() {
    run(async {
        smtp::test(&smtp_settings())
            .await
            .unwrap_or_else(|e| fail("SMTP sign-in", e));
    });
}

#[test]
#[ignore = "signs in to Forward Email; run with pnpm test:forward-email"]
fn finds_the_calendars_on_caldav() {
    run(async {
        let settings = dav_settings(CALDAV);
        let account = dav::discover(&settings, dav::connect_for(&settings), Some(Kind::Calendar))
            .await
            .unwrap_or_else(|e| fail("CalDAV discovery", e));
        assert!(account.found().calendars, "no calendar home");
        let calendars = account
            .collections(Kind::Calendar)
            .await
            .unwrap_or_else(|e| fail("listing calendars", e));
        eprintln!("{} calendars", calendars.len());
    });
}

#[test]
#[ignore = "signs in to Forward Email; run with pnpm test:forward-email"]
fn finds_the_address_books_on_carddav() {
    run(async {
        let settings = dav_settings(CARDDAV);
        let account = dav::discover(&settings, dav::connect_for(&settings), Some(Kind::Contacts))
            .await
            .unwrap_or_else(|e| fail("CardDAV discovery", e));
        assert!(account.found().contacts, "no address book home");
        let books = account
            .collections(Kind::Contacts)
            .await
            .unwrap_or_else(|e| fail("listing address books", e));
        eprintln!("{} address books", books.len());
    });
}

#[test]
#[ignore = "sends through Forward Email; run with FE_LIVE_WRITE=1 pnpm test:forward-email"]
fn sends_a_message_to_itself_that_arrives() {
    if std::env::var("FE_LIVE_WRITE").as_deref() != Ok("1") {
        eprintln!("skipped: set FE_LIVE_WRITE=1 to send one message to the account itself");
        return;
    }
    run(async {
        let address = email();
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let domain = address
            .rsplit_once('@')
            .map(|(_, d)| d)
            .unwrap_or("localhost");
        let message_id = format!("<engine-live-{stamp}@{domain}>");
        let date = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc2822)
            .unwrap();
        let message = format!(
            "From: {address}\r\nTo: {address}\r\nSubject: Forward Email engine test {stamp}\r\nDate: {date}\r\nMessage-ID: {message_id}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSent by the desktop app's mail engine test. It deletes this message once it arrives.\r\n"
        );
        smtp::send(
            &smtp_settings(),
            &address,
            std::slice::from_ref(&address),
            message.as_bytes(),
        )
        .await
        .unwrap_or_else(|e| fail("sending", e));

        let query = SearchQuery {
            message_id: Some(message_id.clone()),
            ..Default::default()
        };
        let deadline = Instant::now() + Duration::from_secs(90);
        let mut session = imap::login(&imap_settings())
            .await
            .unwrap_or_else(|e| fail("IMAP sign-in", e));
        let uid = loop {
            let found = imap::search(&mut session, "INBOX", &query)
                .await
                .unwrap_or_else(|e| fail("searching the inbox", e));
            if let Some(uid) = found.uids.first() {
                break *uid;
            }
            assert!(
                Instant::now() < deadline,
                "the message did not reach the inbox within 90 seconds"
            );
            tokio::time::sleep(Duration::from_secs(3)).await;
        };
        imap::delete_message(&mut session, "INBOX", uid)
            .await
            .unwrap_or_else(|e| fail("deleting the test message", e));
        let _ = session.logout().await;
    });
}
