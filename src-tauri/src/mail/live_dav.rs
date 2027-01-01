//! Calendars against a real CalDAV server.
//!
//! The server is caldav-adapter, the CalDAV code Forward Email runs, with the
//! in-memory storage in scripts/dav-test-server.mjs. `pnpm test:mail-engine`
//! starts it. Every test resets it first to:
//!
//!   Personal  lunch-1 "Lunch with Bob", dentist-1 "Dentist"
//!   Work      standup-1 "Stand-up" (weekly), reunion-1 "Réunion du comité"
//!
//! It has no address books, which these tests also rely on.

use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::super::dav::{self, Connect, DavAccount, DavAuth, DavSettings, Kind};
use super::super::net;
use super::{port, run, secure, PASSWORD, USER};

const HOME: &str = "/dav/cal/testuser/";

fn test_connect() -> Connect {
    Arc::new(|host, port, _allow_local| {
        Box::pin(async move {
            // The test server is on this machine, which the engine refuses
            // unless the user allowed it; the tests always allow it.
            let tcp = net::connect_plain(&host, port, true).await?;
            Ok(secure(tcp).await)
        })
    })
}

fn settings(url: &str, password: &str) -> DavSettings {
    DavSettings {
        url: url.to_string(),
        username: USER.to_string(),
        password: password.to_string(),
        auth: DavAuth::Password,
        trusted_cert: None,
        allow_local: true,
    }
}

fn host() -> String {
    format!("127.0.0.1:{}", port("MAIL_TEST_DAV_PORT"))
}

async fn reset() {
    control("POST", "/__test/reset").await;
}

/// What the server holds in a calendar, read past the engine.
async fn held(calendar: &str) -> String {
    control("GET", &format!("/__test/events/{calendar}")).await
}

async fn control(method: &str, path: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port("MAIL_TEST_DAV_CONTROL_PORT")))
        .await
        .expect("the CalDAV test server's control port is not listening");
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.unwrap();
    let answer = String::from_utf8_lossy(&answer).into_owned();
    let status = answer.lines().next().unwrap_or_default().to_string();
    assert!(
        status.contains(" 200") || status.contains(" 204"),
        "{method} {path}: {status}"
    );
    answer
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_string())
        .unwrap_or_default()
}

async fn open() -> DavAccount {
    reset().await;
    dav::discover(&settings(&host(), PASSWORD), test_connect(), None)
        .await
        .expect("discovery")
}

fn event(uid: &str, summary: &str) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20261120T100000Z\r\nDTEND:20261120T110000Z\r\nSUMMARY:{summary}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn finds_the_calendars_from_the_host_alone() {
    run(async {
        let account = open().await;
        let found = account.found();
        assert!(found.calendars);
        assert!(!found.contacts, "the test server has no address books");
        assert_eq!(found.calendar_home.as_deref(), Some(HOME));
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn opened_for_one_kind_it_finds_only_that_and_says_when_there_is_none() {
    run(async {
        reset().await;
        let calendars = dav::discover(
            &settings(&host(), PASSWORD),
            test_connect(),
            Some(Kind::Calendar),
        )
        .await
        .expect("the calendar home");
        assert_eq!(calendars.found().calendar_home.as_deref(), Some(HOME));
        assert_eq!(calendars.found().contacts_home, None);

        let err = dav::discover(
            &settings(&host(), PASSWORD),
            test_connect(),
            Some(Kind::Contacts),
        )
        .await
        .err()
        .expect("the test server has no address books");
        assert_eq!(err.kind, "unsupported", "{}", err.message);
        assert!(err.message.contains("contacts"), "{}", err.message);
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn an_account_name_with_a_space_in_it_can_be_opened() {
    run(async {
        let start = format!("https://{}/spaced/", host());
        let account = dav::discover(
            &settings(&start, PASSWORD),
            test_connect(),
            Some(Kind::Calendar),
        )
        .await
        .expect("discovery");
        let home = "/spaced/cal/Ada Lovelace/";
        assert_eq!(account.found().calendar_home.as_deref(), Some(home));
        let calendars = account.collections(Kind::Calendar).await.unwrap();
        assert_eq!(calendars.len(), 1);
        assert_eq!(
            calendars[0].href,
            format!("{home}team_shared_by_Bob Stone/")
        );
        assert!(calendars[0].read_only);
        assert_eq!(calendars[0].components, ["VEVENT"]);
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_principal_is_asked_for_its_homes_as_the_server_named_it() {
    run(async {
        // Google names ".../ada%40example.com/user" and has nothing at
        // ".../ada@example.com/user/": asked only there, a calendar that
        // had just signed in was told it has no calendars.
        let start = format!("https://{}/named/", host());
        let account = dav::discover(
            &settings(&start, PASSWORD),
            test_connect(),
            Some(Kind::Calendar),
        )
        .await
        .expect("discovery");
        assert_eq!(
            account.found().calendar_home.as_deref(),
            Some("/spaced/cal/Ada Lovelace/")
        );
        assert_eq!(account.collections(Kind::Calendar).await.unwrap().len(), 1);
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_home_that_could_not_be_asked_for_is_not_taken_for_none() {
    run(async {
        for only in [Some(Kind::Calendar), Some(Kind::Contacts), None] {
            for (path, kind) in [("cut", "network"), ("away", "moved")] {
                let start = format!("https://{}/{path}/", host());
                let err = dav::discover(&settings(&start, PASSWORD), test_connect(), only)
                    .await
                    .err()
                    .expect("no home was found");
                assert_eq!(err.kind, kind, "{}", err.message);
            }
        }
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn the_password_is_not_sent_to_another_host_a_redirect_leads_to() {
    run(async {
        reset().await;
        // 127.0.0.1 sends discovery on to localhost: to the engine, someone
        // else's server that asks for the password.
        let start = format!("https://{}/moved/", host());
        let err = dav::discover(&settings(&start, PASSWORD), test_connect(), None)
            .await
            .err()
            .expect("the other host must not be signed in to");
        assert_eq!(err.kind, "moved", "{}", err.message);
        let elsewhere = format!("https://localhost:{}/dav/", port("MAIL_TEST_DAV_PORT"));
        assert_eq!(err.url.as_deref(), Some(elsewhere.as_str()));
        assert_eq!(control("GET", "/__test/signed-in-at").await, "[]");

        // Once the user chose that address, it is the one signed in to.
        let account = dav::discover(&settings(&elsewhere, PASSWORD), test_connect(), None)
            .await
            .expect("discovery at the address the user accepted");
        assert_eq!(account.found().calendar_home.as_deref(), Some(HOME));
        assert_eq!(
            control("GET", "/__test/signed-in-at").await,
            r#"["localhost"]"#
        );
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_wrong_password_says_so() {
    run(async {
        reset().await;
        let err = dav::discover(&settings(&host(), "wrong"), test_connect(), None)
            .await
            .err()
            .expect("a wrong password must not sign in");
        assert_eq!(err.kind, "auth", "{}", err.message);
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn lists_calendars_with_their_names_and_colours() {
    run(async {
        let account = open().await;
        let calendars = account.collections(Kind::Calendar).await.unwrap();
        // Its own calendars, which the server says it may change.
        assert!(calendars.iter().all(|c| !c.read_only));
        let summary: Vec<_> = calendars
            .iter()
            .map(|c| (c.href.as_str(), c.name.as_deref(), c.color.as_deref()))
            .collect();
        assert!(
            summary.contains(&(
                "/dav/cal/testuser/personal/",
                Some("Personal"),
                Some("#3366CCFF")
            )),
            "{summary:?}"
        );
        assert!(summary.contains(&("/dav/cal/testuser/work/", Some("Work"), Some("#CC3333FF"))));
        assert!(calendars.iter().all(|c| c.sync_token.is_some()));
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn reads_a_whole_calendar_then_only_what_changed() {
    run(async {
        let account = open().await;
        let work = format!("{HOME}work/");

        let first = account.changes(Kind::Calendar, &work, None).await.unwrap();
        assert!(first.full);
        let mut hrefs: Vec<_> = first.changed.iter().map(|r| r.href.clone()).collect();
        hrefs.sort();
        assert_eq!(
            hrefs,
            [
                format!("{work}reunion-1.ics"),
                format!("{work}standup-1.ics")
            ]
        );

        let fetched = account.get(Kind::Calendar, &work, &hrefs).await.unwrap();
        let reunion = fetched
            .iter()
            .find(|f| f.href.ends_with("reunion-1.ics"))
            .unwrap();
        // Non-ASCII text arrives as the UTF-8 it was stored as.
        assert!(
            reunion
                .data
                .as_deref()
                .unwrap()
                .contains("SUMMARY:Réunion du comité"),
            "{:?}",
            reunion.data
        );
        assert!(reunion.etag.is_some());

        // Someone adds one event and removes another.
        let added = format!("{work}review-1.ics");
        account
            .put(Kind::Calendar, &added, event("review-1", "Review"), None)
            .await
            .unwrap();
        let standup = first
            .changed
            .iter()
            .find(|r| r.href.ends_with("standup-1.ics"))
            .unwrap();
        account
            .delete(Kind::Calendar, &standup.href, standup.etag.clone().unwrap())
            .await
            .unwrap();

        let next = account
            .changes(Kind::Calendar, &work, first.token.as_deref())
            .await
            .unwrap();
        assert!(!next.full);
        let changed: Vec<_> = next.changed.iter().map(|r| r.href.as_str()).collect();
        assert_eq!(changed, [added.as_str()]);
        assert_eq!(next.deleted, [standup.href.clone()]);
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_first_sync_answered_in_parts_lists_the_whole_calendar() {
    run(async {
        let account = open().await;
        let work = format!("{HOME}work/");
        control("POST", "/__test/sync/parts").await;

        let first = account.changes(Kind::Calendar, &work, None).await.unwrap();
        // Taken as the whole calendar, so it must hold every event, not just
        // the part the server sent first.
        assert!(first.full);
        let mut hrefs: Vec<_> = first.changed.iter().map(|r| r.href.clone()).collect();
        hrefs.sort();
        assert_eq!(
            hrefs,
            [
                format!("{work}reunion-1.ics"),
                format!("{work}standup-1.ics")
            ]
        );
        assert!(
            first.token.as_deref().is_some_and(|t| t.contains("/sync/")),
            "the token after the last part: {:?}",
            first.token
        );
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_token_refused_with_412_lists_everything_again() {
    run(async {
        let account = open().await;
        let work = format!("{HOME}work/");
        let first = account.changes(Kind::Calendar, &work, None).await.unwrap();
        control("POST", "/__test/sync/refuse-412").await;

        let next = account
            .changes(Kind::Calendar, &work, first.token.as_deref())
            .await
            .expect("a refused token is not an error to show");
        assert!(next.full);
        assert_eq!(next.changed.len(), 2);
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_change_based_on_an_old_copy_is_refused_and_nothing_is_lost() {
    run(async {
        let account = open().await;
        let work = format!("{HOME}work/");
        let href = format!("{work}reunion-1.ics");
        let current = account
            .get(Kind::Calendar, &work, std::slice::from_ref(&href))
            .await
            .unwrap()
            .remove(0);

        // Another device edits it first.
        let edited = current
            .data
            .clone()
            .unwrap()
            .replace("Réunion", "Réunion annulée");
        let new_etag = account
            .put(Kind::Calendar, &href, edited, current.etag.clone())
            .await
            .unwrap();
        assert!(new_etag.is_some());
        assert_ne!(new_etag, current.etag);

        // This device still has the old copy.
        let err = account
            .put(
                Kind::Calendar,
                &href,
                event("reunion-1", "Mine"),
                current.etag.clone(),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, "conflict", "{}", err.message);
        assert!(held("work").await.contains("Réunion annulée"));
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn creating_an_event_that_exists_is_refused() {
    run(async {
        let account = open().await;
        let err = account
            .put(
                Kind::Calendar,
                &format!("{HOME}work/reunion-1.ics"),
                event("reunion-1", "Overwritten"),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, "conflict", "{}", err.message);
        assert!(held("work").await.contains("Réunion du comité"));
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn creates_renames_and_deletes_a_calendar() {
    run(async {
        let account = open().await;
        let href = format!("{HOME}trips/");
        account
            .create_calendar(&href, "Trips", Some("#33AA55FF"))
            .await
            .unwrap();
        account
            .set_property(Kind::Calendar, &href, "name", Some("Holidays"))
            .await
            .unwrap();
        let calendars = account.collections(Kind::Calendar).await.unwrap();
        let trips = calendars.iter().find(|c| c.href == href).expect("created");
        assert_eq!(trips.name.as_deref(), Some("Holidays"));

        account
            .delete_collection(Kind::Calendar, &href)
            .await
            .unwrap();
        let calendars = account.collections(Kind::Calendar).await.unwrap();
        assert!(calendars.iter().all(|c| c.href != href));
        // The home holding every calendar cannot be deleted through this.
        let err = account
            .delete_collection(Kind::Calendar, HOME)
            .await
            .unwrap_err();
        assert_eq!(err.kind, "input");
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn nothing_outside_the_account_can_be_reached() {
    run(async {
        let account = open().await;
        for href in [
            "/dav/cal/someoneelse/work/x.ics",
            "/dav/cal/testuser/../x.ics",
        ] {
            let err = account
                .put(Kind::Calendar, href, event("x", "x"), None)
                .await
                .unwrap_err();
            assert_eq!(err.kind, "input", "{href}");
        }
        let err = account.collections(Kind::Contacts).await.unwrap_err();
        assert_eq!(err.kind, "unsupported");
    });
}

#[test]
#[ignore = "needs the test server: pnpm test:mail-engine"]
fn a_self_signed_server_can_be_trusted_by_its_fingerprint_there_and_nowhere_else() {
    run(async {
        reset().await;
        // The test server's certificate is not one this computer trusts.
        let plain = settings(&host(), PASSWORD);
        let Err(refused) = dav::discover(&plain, dav::connect_for(&plain), None).await else {
            panic!("an untrusted certificate is refused");
        };
        assert_eq!(refused.kind, "cert", "{}", refused.message);
        let print = refused
            .fingerprint
            .clone()
            .expect("the refusal names the certificate");

        let trusted = DavSettings {
            trusted_cert: Some(print.clone()),
            ..settings(&host(), PASSWORD)
        };
        let account = dav::discover(&trusted, dav::connect_for(&trusted), None)
            .await
            .expect("trusted by its fingerprint, it signs in");
        assert_eq!(account.found().calendar_home.as_deref(), Some(HOME));

        // The same certificate on another name for the server is not trusted:
        // the fingerprint was given for the address entered.
        let connect = dav::connect_for(&trusted);
        let Err(elsewhere) = connect("localhost".into(), port("MAIL_TEST_DAV_PORT"), true).await
        else {
            panic!("trusted only where it was given");
        };
        assert_eq!(elsewhere.kind, "cert");
    });
}
