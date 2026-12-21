//! The mail engine for the Forward Email terminal client.
//!
//! The terminal client is the webmail on Node (src/cli), which cannot open a
//! connection to a mail server by itself any more than a web page can. It
//! starts this program and talks to it over standard input and output, in
//! the messages the browser extension's host speaks (../src/mail/host.rs):
//! the same commands, with the same rules, as the desktop app's window. So
//! an account on any provider works in the terminal, and its password and
//! mail go from this computer straight to that provider.
//!
//! Nothing secret is on the command line or in the environment: the client
//! sends passwords in its requests, as the desktop window does.
//!
//!   forwardemail-engine --settings <folder>   answer the client
//!   forwardemail-engine --version             print the version
//!
//! Two commands are this program's own: `device_key_get` and
//! `device_key_set`, the key in the operating system's credential store
//! that the client seals saved passwords with (as the app's
//! ../src/device_key.rs does for the desktop window).

// Everything the app's windows use and this program does not (the browser
// registration, the dialogs' bookkeeping) is unused here.
#[allow(dead_code)]
#[path = "../../src/mail/mod.rs"]
mod mail;
#[path = "../../src/redaction.rs"]
mod redaction;

use std::path::PathBuf;

use mail::host::{OwnAnswer, Peer};
use mail::MailError;
use serde_json::{Map, Value};

const SERVICE: &str = "net.forwardemail.mail";
/// Apart from the desktop app's key: the terminal client has storage of its own.
const ACCOUNT: &str = "terminal-local-storage-seal-key";

fn store_error(error: impl ToString) -> MailError {
    MailError::new("keychain", error.to_string())
}

/// The stored key, or null when there is none yet. An error means the store
/// itself could not be reached (no Secret Service running, access denied).
fn key_get() -> Result<Value, MailError> {
    let entry = keyring::Entry::new(SERVICE, ACCOUNT).map_err(store_error)?;
    match entry.get_password() {
        Ok(value) => Ok(Value::String(value)),
        Err(keyring::Error::NoEntry) => Ok(Value::Null),
        Err(error) => Err(store_error(error)),
    }
}

fn key_set(value: &str) -> Result<Value, MailError> {
    if value.is_empty() || value.len() > 256 {
        return Err(MailError::input("That is not a key"));
    }
    keyring::Entry::new(SERVICE, ACCOUNT)
        .and_then(|entry| entry.set_password(value))
        .map(|()| Value::Null)
        .map_err(store_error)
}

/// The store can wait on a prompt, so it is asked off the async workers.
fn blocking(work: impl FnOnce() -> Result<Value, MailError> + Send + 'static) -> OwnAnswer {
    Box::pin(async move {
        tokio::task::spawn_blocking(work)
            .await
            .unwrap_or_else(|error| Err(store_error(error)))
    })
}

fn own(cmd: &str, mut args: Map<String, Value>) -> Result<OwnAnswer, Map<String, Value>> {
    match cmd {
        "device_key_get" => Ok(blocking(key_get)),
        "device_key_set" => {
            let value = match args.remove("value") {
                Some(Value::String(value)) => value,
                _ => String::new(),
            };
            Ok(blocking(move || key_set(&value)))
        }
        _ => Err(args),
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let settings = match args.next().as_deref() {
        Some("--version") => {
            println!("{}", env!("FE_VERSION"));
            return;
        }
        Some("--settings") => args.next().filter(|dir| !dir.is_empty()).map(PathBuf::from),
        _ => None,
    };
    let Some(settings) = settings else {
        eprintln!(
            "forwardemail-engine is the mail engine of the Forward Email terminal client, \
             which starts it by itself. Run `forwardemail` instead."
        );
        std::process::exit(2);
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("forwardemail-engine could not start: {error}");
            std::process::exit(1);
        }
    };
    // The engine's tasks are started from this thread, which reads the requests.
    let _entered = runtime.enter();
    mail::host::serve(Peer {
        settings: Some(settings),
        keeps_local_servers: true,
        own,
    })
}
