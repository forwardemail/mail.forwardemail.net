//! Contacts against a real CardDAV server.
//!
//! The server is Radicale in Docker, started by scripts/radicale-test-server.mjs
//! when `pnpm test:mail-engine` runs and Docker is available. Radicale also
//! serves calendars from the same home, so these tests cover a server that has
//! both. Every test resets it first to:
//!
//!   /testuser/contacts/   address book "Contacts": bob.vcf "Bob Stone",
//!                         renee.vcf "Renée Dürr"
//!   /testuser/calendar/   calendar "Personal", empty
//!
//! newuser has no collections at all after a reset, as on a fresh install.

use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::super::dav::{self, Connect, DavAccount, DavAuth, DavSettings, Kind};
use super::super::net;
use super::{port, run, secure, PASSWORD, USER};

const HOME: &str = "/testuser/";
const BOOK: &str = "/testuser/contacts/";

fn test_connect() -> Connect {
    Arc::new(|host, port, _allow_local| {
        Box::pin(async move {
            // Radicale is on this machine, which the engine refuses unless the
            // user allowed it; the tests always allow it.
            let tcp = net::connect_plain(&host, port, true).await?;
            Ok(secure(tcp).await)
        })
    })
}

fn settings(user: &str, password: &str) -> DavSettings {
    DavSettings {
        url: format!("127.0.0.1:{}", port("MAIL_TEST_CARDDAV_PORT")),
        username: user.to_string(),
        password: password.to_string(),
        auth: DavAuth::Password,
        trusted_cert: None,
        allow_local: true,
    }
}

async fn control(method: &str, path: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port("MAIL_TEST_CARDDAV_CONTROL_PORT")))
        .await
        .expect("the Radicale control port is not listening");
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.unwrap();
    let answer = String::from_utf8_lossy(&answer).into_owned();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap_or((&answer, ""));
    let status = head.lines().next().unwrap_or_default();
    assert!(
        status.contains(" 200") || status.contains(" 204"),
        "{method} {path}: {status} {body}"
    );
    body.to_string()
}

/// What the server holds in the address book, read past the engine.
async fn held() -> String {
    control("GET", "/__test/cards/contacts").await
}

async fn open(only: Option<Kind>) -> DavAccount {
    control("POST", "/__test/reset").await;
    dav::discover(&settings(USER, PASSWORD), test_connect(), only)
        .await
        .expect("discovery")
}

fn card(uid: &str, name: &str, email: &str) -> String {
    format!(
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:{uid}\r\nFN:{name}\r\nEMAIL;TYPE=INTERNET:{email}\r\nEND:VCARD\r\n"
    )
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn finds_contacts_and_calendars_on_one_server_from_the_host_alone() {
    run(async {
        let found = open(None).await.found();
        assert!(found.calendars && found.contacts);
        assert_eq!(found.contacts_home.as_deref(), Some(HOME));
        assert_eq!(found.calendar_home.as_deref(), Some(HOME));

        let contacts_only = open(Some(Kind::Contacts)).await.found();
        assert_eq!(contacts_only.contacts_home.as_deref(), Some(HOME));
        assert_eq!(contacts_only.calendar_home, None);
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn a_wrong_password_says_so() {
    run(async {
        control("POST", "/__test/reset").await;
        let err = dav::discover(
            &settings(USER, "wrong"),
            test_connect(),
            Some(Kind::Contacts),
        )
        .await
        .err()
        .expect("a wrong password must not sign in");
        assert_eq!(err.kind, "auth", "{}", err.message);
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn address_books_and_calendars_sharing_a_home_are_told_apart() {
    run(async {
        let account = open(None).await;
        let books = account.collections(Kind::Contacts).await.unwrap();
        let summary: Vec<_> = books
            .iter()
            .map(|c| (c.href.as_str(), c.name.as_deref()))
            .collect();
        assert_eq!(summary, [(BOOK, Some("Contacts"))]);
        assert!(books[0].supports_sync && books[0].sync_token.is_some());
        assert!(!books[0].read_only);

        let calendars = account.collections(Kind::Calendar).await.unwrap();
        let hrefs: Vec<_> = calendars.iter().map(|c| c.href.as_str()).collect();
        assert_eq!(hrefs, ["/testuser/calendar/"]);
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn reads_the_address_book_then_only_what_changed() {
    run(async {
        let account = open(Some(Kind::Contacts)).await;

        let first = account.changes(Kind::Contacts, BOOK, None).await.unwrap();
        assert!(first.full);
        let mut hrefs: Vec<_> = first.changed.iter().map(|r| r.href.clone()).collect();
        hrefs.sort();
        assert_eq!(
            hrefs,
            [format!("{BOOK}bob.vcf"), format!("{BOOK}renee.vcf")]
        );

        let fetched = account.get(Kind::Contacts, BOOK, &hrefs).await.unwrap();
        let renee = fetched
            .iter()
            .find(|f| f.href.ends_with("renee.vcf"))
            .unwrap();
        // Non-ASCII text arrives as the UTF-8 it was stored as.
        assert!(
            renee.data.as_deref().unwrap().contains("FN:Renée Dürr"),
            "{:?}",
            renee.data
        );
        assert!(renee.etag.is_some());

        // Someone adds one card and removes another.
        let added = format!("{BOOK}zoe.vcf");
        account
            .put(
                Kind::Contacts,
                &added,
                card("zoe", "Zoe Muller", "zoe@example.net"),
                None,
            )
            .await
            .unwrap();
        account
            .delete(Kind::Contacts, &renee.href, renee.etag.clone().unwrap())
            .await
            .unwrap();

        let next = account
            .changes(Kind::Contacts, BOOK, first.token.as_deref())
            .await
            .unwrap();
        assert!(!next.full, "the sync token was accepted");
        let changed: Vec<_> = next.changed.iter().map(|r| r.href.as_str()).collect();
        assert_eq!(changed, [added.as_str()]);
        assert_eq!(next.deleted, [renee.href.clone()]);

        let now = held().await;
        assert!(
            now.contains("FN:Zoe Muller") && !now.contains("Renée"),
            "{now}"
        );
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn a_change_based_on_an_old_copy_is_refused_and_nothing_is_lost() {
    run(async {
        let laptop = open(Some(Kind::Contacts)).await;
        let phone = dav::discover(
            &settings(USER, PASSWORD),
            test_connect(),
            Some(Kind::Contacts),
        )
        .await
        .unwrap();
        let bob = format!("{BOOK}bob.vcf");
        let read = laptop
            .get(Kind::Contacts, BOOK, std::slice::from_ref(&bob))
            .await
            .unwrap();
        let old_etag = read[0].etag.clone().unwrap();

        // The phone edits Bob first.
        phone
            .put(
                Kind::Contacts,
                &bob,
                card("bob", "Bob (phone)", "bob@example.com"),
                Some(old_etag.clone()),
            )
            .await
            .unwrap();

        let err = laptop
            .put(
                Kind::Contacts,
                &bob,
                card("bob", "Bob (laptop)", "bob@example.com"),
                Some(old_etag.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, "conflict", "{}", err.message);
        let err = laptop
            .delete(Kind::Contacts, &bob, old_etag)
            .await
            .unwrap_err();
        assert_eq!(err.kind, "conflict", "{}", err.message);
        let now = held().await;
        assert!(
            now.contains("FN:Bob (phone)") && !now.contains("laptop"),
            "{now}"
        );
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn creating_a_card_that_exists_is_refused() {
    run(async {
        let account = open(Some(Kind::Contacts)).await;
        let err = account
            .put(
                Kind::Contacts,
                &format!("{BOOK}bob.vcf"),
                card("bob", "Someone else", "x@example.com"),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, "conflict", "{}", err.message);
        assert!(held().await.contains("FN:Bob Stone"));
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn another_users_address_book_cannot_be_reached() {
    run(async {
        let account = open(Some(Kind::Contacts)).await;
        for href in ["/newuser/contacts/x.vcf", "/testuser/../newuser/x.vcf"] {
            let err = account
                .put(Kind::Contacts, href, card("x", "x", "x@example.com"), None)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "input", "{href}");
        }
    });
}

#[test]
#[ignore = "needs Radicale: pnpm test:mail-engine with Docker running"]
fn a_new_account_has_no_address_book_until_one_is_created() {
    run(async {
        control("POST", "/__test/reset").await;
        let account = dav::discover(
            &settings("newuser", "newpass"),
            test_connect(),
            Some(Kind::Contacts),
        )
        .await
        .expect("the home is found even with nothing in it");
        assert_eq!(account.found().contacts_home.as_deref(), Some("/newuser/"));
        assert!(account
            .collections(Kind::Contacts)
            .await
            .unwrap()
            .is_empty());

        // What the app does then: create one, and use it.
        account
            .create_address_book("/newuser/contacts/", "Contacts")
            .await
            .unwrap();
        let books = account.collections(Kind::Contacts).await.unwrap();
        let summary: Vec<_> = books
            .iter()
            .map(|c| (c.href.as_str(), c.name.as_deref()))
            .collect();
        assert_eq!(summary, [("/newuser/contacts/", Some("Contacts"))]);
        account
            .put(
                Kind::Contacts,
                "/newuser/contacts/first.vcf",
                card("first", "First Contact", "first@example.org"),
                None,
            )
            .await
            .unwrap();
        let listed = account
            .changes(Kind::Contacts, "/newuser/contacts/", None)
            .await
            .unwrap();
        assert_eq!(listed.changed.len(), 1);

        // Outside the home is refused, as for everything else.
        let err = account
            .create_address_book("/testuser/stolen/", "x")
            .await
            .unwrap_err();
        assert_eq!(err.kind, "input");
    });
}
