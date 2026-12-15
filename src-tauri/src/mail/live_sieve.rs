//! Filters on the server (ManageSieve) against Dovecot with Pigeonhole,
//! which most self-hosted mail servers run.
//!
//! `pnpm test:mail-engine sieve` starts it in Docker
//! (scripts/dovecot-test-server.mjs). It takes any user name with the
//! password below and gives each its own empty set of scripts, so every test
//! signs in as a user of its own and nothing has to be reset.

use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use super::super::sieve::{self, Conn};
use super::super::MailError;
use super::{port, run, secure};

const PASSWORD: &str = "pass";

async fn sign_in(user: &str, password: &str) -> Result<Conn<TlsStream<TcpStream>>, MailError> {
    let tcp = TcpStream::connect(("127.0.0.1", port("MAIL_TEST_SIEVE_PORT")))
        .await
        .expect("the test filter service is not listening");
    let tcp = sieve::ready_for_tls(tcp).await?;
    let (conn, offered) = sieve::sign_in(secure(tcp).await, user, password).await?;
    assert!(offered.extensions.iter().any(|e| e == "fileinto"));
    Ok(conn)
}

// As the app's filter builder writes them.
const FILTERS: &str = concat!(
    "require [\"fileinto\", \"imap4flags\"];\n\n",
    "# rule: Lists\n",
    "if header :contains \"list-id\" \"rust-users\" {\n",
    "  addflag \"\\\\Seen\";\n",
    "  fileinto \"Lists/rust-users\";\n",
    "  stop;\n",
    "}\n",
);

#[test]
#[ignore = "needs the test filter service: pnpm test:mail-engine"]
fn filters_are_saved_made_to_run_read_back_and_removed() {
    run(async {
        let mut conn = sign_in("sieve-roundtrip", PASSWORD).await.unwrap();
        assert_eq!(sieve::scripts(&mut conn).await.unwrap(), []);

        sieve::put(&mut conn, "webmail-filters", FILTERS, true)
            .await
            .unwrap();
        let listed = sieve::scripts(&mut conn).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "webmail-filters");
        assert!(listed[0].active);
        // Byte for byte: the app compares what it reads with what it last
        // read to tell whether another device changed the filters.
        assert_eq!(
            sieve::get(&mut conn, "webmail-filters").await.unwrap(),
            FILTERS
        );

        // Saved again over itself, as every later save is.
        let longer = format!("{FILTERS}\n# rule: Second\nif false {{ stop; }}\n");
        sieve::put(&mut conn, "webmail-filters", &longer, true)
            .await
            .unwrap();
        assert_eq!(
            sieve::get(&mut conn, "webmail-filters").await.unwrap(),
            longer
        );

        sieve::remove(&mut conn, "webmail-filters").await.unwrap();
        assert_eq!(sieve::scripts(&mut conn).await.unwrap(), []);
        // Removing what is gone is not an error.
        sieve::remove(&mut conn, "webmail-filters").await.unwrap();
        sieve::goodbye(&mut conn).await;
    });
}

#[test]
#[ignore = "needs the test filter service: pnpm test:mail-engine"]
fn a_script_another_app_has_running_is_left_running() {
    run(async {
        let mut conn = sign_in("sieve-other-app", PASSWORD).await.unwrap();
        // A name with a space and a quote mark, as other apps make them.
        let theirs = "Out of \"office\" 2027";
        sieve::put(&mut conn, theirs, "keep;\n", true)
            .await
            .unwrap();

        let err = sieve::put(&mut conn, "webmail-filters", FILTERS, true)
            .await
            .unwrap_err();
        assert_eq!(err.kind, "conflict");
        let listed = sieve::scripts(&mut conn).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, theirs);
        assert!(listed[0].active);

        sieve::remove(&mut conn, theirs).await.unwrap();
        sieve::goodbye(&mut conn).await;
    });
}

#[test]
#[ignore = "needs the test filter service: pnpm test:mail-engine"]
fn a_script_the_server_cannot_run_is_refused_with_its_reason_and_not_stored() {
    run(async {
        let mut conn = sign_in("sieve-refused", PASSWORD).await.unwrap();
        let err = sieve::put(
            &mut conn,
            "webmail-filters",
            "require [\"no-such-extension\"];\nkeep;\n",
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind, "input");
        assert!(err.message.contains("no-such-extension"), "{}", err.message);
        assert_eq!(sieve::scripts(&mut conn).await.unwrap(), []);
        assert_eq!(
            sieve::get(&mut conn, "webmail-filters")
                .await
                .unwrap_err()
                .kind,
            "missing"
        );
        sieve::goodbye(&mut conn).await;
    });
}

#[test]
#[ignore = "needs the test filter service: pnpm test:mail-engine"]
fn a_wrong_password_is_an_auth_error() {
    run(async {
        let err = sign_in("sieve-wrong", "not-the-password")
            .await
            .err()
            .expect("refused");
        assert_eq!(err.kind, "auth");
    });
}
