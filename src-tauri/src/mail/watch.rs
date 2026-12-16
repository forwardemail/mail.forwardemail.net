//! Watching an account's inbox for changes, with IMAP IDLE.
//!
//! IDLE parks a connection on one folder and the server speaks when the
//! folder changes. The connection the commands use cannot be parked, so the
//! watcher keeps a second one. It only ever tells the main window that the
//! inbox changed; the window then reads the folder through the usual
//! commands, so nothing a server sends here reaches the app as data.

use std::sync::Arc;
use std::time::Duration;

use async_imap::imap_proto::Response;
use async_imap::types::UnsolicitedResponse;
use serde::Serialize;

use super::command;
use super::error::MailError;
use super::imap::{self, ImapSettings};
use super::Refusal;

/// How long to stay parked before asking again. Servers drop an idle
/// connection after about half an hour, and a connection that died while the
/// computer slept is only noticed when this runs out.
pub(super) const IDLE_FOR: Duration = Duration::from_secs(5 * 60);
pub(super) const FIRST_RETRY: Duration = Duration::from_secs(5);
pub(super) const LAST_RETRY: Duration = Duration::from_secs(5 * 60);

pub const CHANGED_EVENT: &str = "mail:changed";

/// Where a watcher says that an account's inbox changed: the main window in
/// the desktop app, the browser extension in its host (host.rs). Given the
/// account's handle and whether only flags changed.
pub type Notify = Arc<dyn Fn(Changed<'_>) + Send + Sync>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changed<'a> {
    handle: &'a str,
    folder: &'a str,
    /// Only flags changed: nothing arrived and nothing left. Often the
    /// app's own change to a message coming back over the second
    /// connection, so the app need not look for new mail.
    flags_only: bool,
}

/// What one thing the server said means for the app.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Said {
    /// "Still here" and the like.
    Nothing,
    Flags,
    /// New mail, removed mail, or something this module does not know.
    Change,
}

fn said(response: &Response<'_>) -> Said {
    match response {
        Response::Fetch(..) => Said::Flags,
        Response::Continue { .. } => Said::Nothing,
        Response::Data {
            status: async_imap::imap_proto::Status::Ok,
            ..
        } => Said::Nothing,
        _ => Said::Change,
    }
}

/// One IDLE round on the open folder: start it, wait up to `wait` for the
/// server to say something, and end it. Returns what was said, including the
/// rest of a burst that arrived while the round was being ended, so a new
/// message right after a flag change is not taken for another flag change.
///
/// The library's own IDLE start reads the text of a refusal with unwrap, so
/// a server that answered a bare "BAD" aborted the app, and it waited out
/// the whole time limit on a "NO". Here a refusal is an ordinary error.
pub(super) async fn idle_round(
    session: &mut imap::Session,
    wait: Duration,
) -> Result<Vec<Said>, MailError> {
    let mut heard: Vec<Said> = Vec::new();
    // Whatever the server said before this round, on the session's queue.
    while let Ok(next) = session.unsolicited_responses.try_recv() {
        heard.push(match next {
            UnsolicitedResponse::Other(data) => said(data.parsed()),
            _ => Said::Change,
        });
    }

    let id = imap::timed(
        imap::LOGIN_TIMEOUT,
        "watching the inbox",
        session.run_command("IDLE"),
    )
    .await?;
    imap::timed(imap::LOGIN_TIMEOUT, "watching the inbox", async {
        loop {
            let line = command::read(session).await?;
            let parsed = line.parsed();
            if let Response::Continue { .. } = parsed {
                return Ok::<(), MailError>(());
            }
            if let Some(verdict) = command::last_line(parsed, &id) {
                verdict?;
                return Err(MailError::new(
                    "server",
                    "The server ended the watch before it began",
                ));
            }
            heard.push(said(parsed));
        }
    })
    .await?;

    // Some(true) when the server ended IDLE itself, which needs no DONE.
    let waited = tokio::time::timeout(wait, async {
        loop {
            let line = command::read(session).await?;
            let parsed = line.parsed();
            if let Some(verdict) = command::last_line(parsed, &id) {
                verdict?;
                return Ok::<bool, MailError>(true);
            }
            match said(parsed) {
                Said::Nothing => continue,
                other => {
                    heard.push(other);
                    return Ok(false);
                }
            }
        }
    })
    .await;
    let ended_by_server = match waited {
        Err(_) => false,
        Ok(result) => result?,
    };
    if ended_by_server {
        return Ok(heard);
    }

    imap::timed(
        imap::LOGIN_TIMEOUT,
        "watching the inbox",
        session.run_command_untagged("DONE"),
    )
    .await?;
    imap::timed(imap::LOGIN_TIMEOUT, "watching the inbox", async {
        loop {
            let line = command::read(session).await?;
            let parsed = line.parsed();
            if let Some(verdict) = command::last_line(parsed, &id) {
                return verdict;
            }
            heard.push(said(parsed));
        }
    })
    .await?;
    Ok(heard)
}

/// None when nothing was said, otherwise whether it was all about flags.
fn flags_only(all: &[Said]) -> Option<bool> {
    let heard: Vec<Said> = all
        .iter()
        .copied()
        .filter(|s| *s != Said::Nothing)
        .collect();
    (!heard.is_empty()).then(|| heard.iter().all(|s| *s == Said::Flags))
}

fn tell(notify: &Notify, handle: &str, flags_only: bool) {
    notify(Changed {
        handle,
        folder: "INBOX",
        flags_only,
    });
}

enum End {
    /// The server has no IDLE. The app keeps checking on a timer instead.
    Unsupported,
}

async fn watch(
    notify: &Notify,
    handle: &str,
    settings: &ImapSettings,
    refused: &Refusal,
    was_connected: &mut bool,
    retry: &mut Duration,
) -> Result<End, MailError> {
    let mut session = refused.sign_in(imap::login(settings)).await?;
    if !imap::has_capability(&mut session, "IDLE").await? {
        let _ = tokio::time::timeout(Duration::from_secs(5), session.logout()).await;
        return Ok(End::Unsupported);
    }
    imap::examine(&mut session, "INBOX").await?;
    // Whatever the server said before the watch began is not a change.
    while session.unsolicited_responses.try_recv().is_ok() {}
    // Back after a dropped connection: whatever arrived meanwhile was missed.
    if *was_connected {
        tell(notify, handle, false);
    }
    *was_connected = true;

    loop {
        let heard = idle_round(&mut session, IDLE_FOR).await?;
        // A full round trip worked, so the next failure starts from a short wait.
        *retry = FIRST_RETRY;
        if let Some(flags_only) = flags_only(&heard) {
            tell(notify, handle, flags_only);
        }
    }
}

/// Runs until the task is aborted (the account signed out) or the server
/// refuses the password. A server without IDLE parks the task instead of
/// ending it: mail_watch starts a new watcher when the old one has finished,
/// and the answer would not change. A refusal that the server says is only
/// for now (kind "busy": maintenance, too many connections) is retried like a
/// dropped connection.
///
/// `catch_up` says the app may have missed changes (it is restarting the
/// watcher after the computer woke or the network changed), so the first
/// successful look at the inbox is announced as a change.
pub async fn run(
    notify: Notify,
    handle: String,
    settings: ImapSettings,
    refused: Arc<Refusal>,
    catch_up: bool,
) {
    let mut was_connected = catch_up;
    let mut retry = FIRST_RETRY;
    loop {
        match watch(
            &notify,
            &handle,
            &settings,
            &refused,
            &mut was_connected,
            &mut retry,
        )
        .await
        {
            Ok(End::Unsupported) => return std::future::pending().await,
            // Trying a refused password again and again gets accounts locked.
            // The refusal is kept on the account (so mail_watch does not start
            // another watcher) and the task ends; the app starts watching
            // again once the user has given the password again.
            Err(err) if err.kind == "auth" => return,
            Err(_) => {}
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(LAST_RETRY);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &[u8]) -> Said {
        said(&Response::parse(line).unwrap().1)
    }

    #[test]
    fn a_flag_change_alone_is_only_flags() {
        let flags = parse(b"* 3 FETCH (UID 9 FLAGS (\\Seen))\r\n");
        assert!(flags == Said::Flags);
        assert_eq!(flags_only(&[flags]), Some(true));
    }

    #[test]
    fn new_mail_in_a_burst_of_flag_changes_is_a_change() {
        let flags = parse(b"* 3 FETCH (UID 9 FLAGS (\\Seen))\r\n");
        let exists = parse(b"* 4 EXISTS\r\n");
        let expunge = parse(b"* 2 EXPUNGE\r\n");
        assert_eq!(flags_only(&[flags, exists]), Some(false));
        assert_eq!(flags_only(&[expunge]), Some(false));
    }

    #[test]
    fn still_here_is_nothing() {
        let still_here = parse(b"* OK Still here\r\n");
        assert!(still_here == Said::Nothing);
        assert_eq!(flags_only(&[still_here]), None);
        assert_eq!(flags_only(&[]), None);
    }
}
