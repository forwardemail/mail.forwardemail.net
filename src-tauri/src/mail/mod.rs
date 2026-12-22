//! Mail engine for accounts on a custom IMAP server
//! (docs/custom-imap-smtp-architecture.md).
//!
//! The webview can use these commands to open a TLS connection to a mail
//! server and act on a mailbox, so they are kept narrow:
//!
//! - only the main window may call them; the compose windows and anything
//!   else are refused
//! - only `mail_test` and `mail_open` take a server name. Every other command
//!   takes a handle this module issued, and a handle cannot be pointed at
//!   another server. `mail_autoconfig` takes an email address and asks only
//!   the places autoconfig.rs builds from its domain
//! - sign-in attempts and sends are rate limited
//! - no command returns a password

mod autoconfig;
#[cfg(all(not(standalone_engine), any(mobile, test)))]
mod background;
mod command;
mod dav;
mod diagnose;
mod error;
// The browser extension's host, a program a desktop browser starts, and
// the terminal client's engine (engine/), which answers the same way.
#[cfg(any(desktop, standalone_engine))]
pub mod host;
mod imap;
mod lean;
#[cfg(all(test, not(standalone_engine)))]
mod live;
#[cfg(all(test, not(standalone_engine)))]
mod live_forward_email;
mod local_hosts;
mod net;
mod oauth;
mod scram;
mod sieve;
mod smtp;
mod watch;
// The commands as the app's windows call them. The terminal client's engine
// program has no window and is built without them.
#[cfg(not(standalone_engine))]
mod window;
#[cfg(not(standalone_engine))]
pub use window::*;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use tokio::sync::{Mutex, Notify};

/// Where the engine's tasks run: the app's own runtime, or, in the terminal
/// client's engine program (engine/), the one that program starts.
#[cfg(not(standalone_engine))]
pub(crate) use tauri::async_runtime as rt;
#[cfg(standalone_engine)]
pub(crate) mod rt {
    use std::future::Future;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    /// A started task, with what the engine uses of the app's own handle.
    pub struct JoinHandle<T>(tokio::task::JoinHandle<T>);

    impl<T> JoinHandle<T> {
        pub fn abort(&self) {
            self.0.abort();
        }

        pub fn inner(&self) -> &tokio::task::JoinHandle<T> {
            &self.0
        }
    }

    impl<T> Future for JoinHandle<T> {
        type Output = Result<T, tokio::task::JoinError>;

        fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            Pin::new(&mut self.0).poll(cx)
        }
    }

    pub fn spawn<F>(task: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        JoinHandle(tokio::spawn(task))
    }

    pub fn block_on<F: Future>(future: F) -> F::Output {
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => runtime.block_on(future),
            // (a test that starts no runtime of its own)
            Err(_) => tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("a runtime")
                .block_on(future),
        }
    }
}

pub use error::MailError;
use imap::{ImapSettings, Session};

const MAX_ACCOUNTS: usize = 16;
const SIGN_INS_PER_MINUTE: usize = 12;
const SENDS_PER_MINUTE: usize = 30;
const LOOKUPS_PER_MINUTE: usize = 10;
/// Sign-ins that got no further than a server name that could not be found.
/// Counted apart from the ones that reached a server: see `MailState::sign_in`.
const NAMES_NOT_FOUND_PER_MINUTE: usize = 60;
/// A message larger than this is not appended from the webview in one call.
const MAX_APPEND_BYTES: usize = 64 * 1024 * 1024;

/// When a connection last answered, on both clocks. `Instant` does not
/// count time the computer spent asleep (on macOS it stops), so a connection
/// used just before a night's sleep looked seconds old in the morning and was
/// not checked before use. The wall clock does count it, but can be set back;
/// the larger of the two is the time that passed.
#[derive(Clone, Copy)]
struct LastUsed {
    instant: Instant,
    wall: SystemTime,
}

impl LastUsed {
    fn now() -> Self {
        Self {
            instant: Instant::now(),
            wall: SystemTime::now(),
        }
    }

    fn elapsed(&self, instant_now: Instant, wall_now: SystemTime) -> Duration {
        let awake = instant_now.saturating_duration_since(self.instant);
        let wall = wall_now.duration_since(self.wall).unwrap_or_default();
        awake.max(wall)
    }
}

/// One IMAP connection of an account, and when it last answered.
struct Connection {
    /// None after a dropped connection; the next command signs in again.
    slot: Mutex<Option<Session>>,
    used: StdMutex<LastUsed>,
}

impl Connection {
    fn new(session: Option<Session>) -> Self {
        Self {
            slot: Mutex::new(session),
            used: StdMutex::new(LastUsed::now()),
        }
    }

    fn idle_for(&self) -> Duration {
        self.used
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .elapsed(Instant::now(), SystemTime::now())
    }

    fn touch(&self) {
        *self.used.lock().unwrap_or_else(|e| e.into_inner()) = LastUsed::now();
    }
}

/// The server refused an account's password. Until the account is opened
/// again (with a new password, or because the user asked to try again),
/// nothing signs in with it: every failed sign-in counts against the account
/// on the server, and the app asks for mail from many places on its own, so
/// trying again on each of them got accounts locked or the address blocked.
#[derive(Default)]
pub(super) struct Refusal(StdMutex<Option<MailError>>);

impl Refusal {
    pub(super) fn get(&self) -> Option<MailError> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Run a sign-in, unless the password was refused before. A refusal is
    /// kept; any other failure (the network, a busy server) is not.
    pub(super) async fn sign_in<T>(
        &self,
        attempt: impl std::future::Future<Output = Result<T, MailError>>,
    ) -> Result<T, MailError> {
        if let Some(refused) = self.get() {
            return Err(refused);
        }
        let result = attempt.await;
        if let Err(err) = &result {
            if err.kind == "auth" {
                *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(err.clone());
            }
        }
        result
    }
}

/// A connection quiet for longer than this is checked with NOOP before a
/// command goes out on it. After sleep or a network change the socket can be
/// dead without anything having said so, and a command written into it waits
/// out its whole timeout (90 s) while holding the account's connection.
const CHECK_AFTER_IDLE: Duration = Duration::from_secs(60);
/// The same for commands that must not run twice: a shorter quiet spell is
/// enough to check first, because a failure after sending one cannot be
/// retried.
const CHECK_AFTER_IDLE_ONCE: Duration = Duration::from_secs(10);

struct Account {
    settings: ImapSettings,
    /// One connection, used by one command at a time.
    session: Connection,
    /// A second connection for whole messages and attachments, opened the
    /// first time one is asked for. A download can run for minutes; on the
    /// one connection it held up every list, flag change and move behind it.
    downloads: Connection,
    /// Whether the server counts changes to a folder, once that is known.
    counter: imap::ChangeCounter,
    /// Set when the folder list with its counts in one command timed out,
    /// so the list is asked for the slower way from then on (imap::folders).
    plain_list: std::sync::atomic::AtomicBool,
    /// The task parked on the inbox (watch.rs), once the app asks for one.
    watcher: StdMutex<Option<rt::JoinHandle<()>>>,
    /// Shared with the watcher, which signs in on its own connection.
    refused: Arc<Refusal>,
}

impl Account {
    fn stop_watching(&self) {
        let task = self
            .watcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(task) = task {
            task.abort();
        }
    }
}

/// A calendar or contacts server as it was opened.
struct DavEntry {
    settings: dav::DavSettings,
    kind: dav::Kind,
    account: Arc<dav::DavAccount>,
}

/// The handle of an entry opened with exactly these settings. A page that
/// reloads opens its accounts again, and gets the same handle back instead of
/// leaving the old entry (and for IMAP, its connections) behind.
fn handle_with<V>(map: &HashMap<String, V>, same: impl Fn(&V) -> bool) -> Option<String> {
    map.iter()
        .find(|(_, value)| same(value))
        .map(|(handle, _)| handle.clone())
}

/// Take out the entries a new sign-in to the same login replaces, such as
/// one with an expired access token or an old password.
fn take_where<V>(map: &mut HashMap<String, V>, replaced: impl Fn(&V) -> bool) -> Vec<V> {
    let handles: Vec<String> = map
        .iter()
        .filter(|(_, value)| replaced(value))
        .map(|(handle, _)| handle.clone())
        .collect();
    handles
        .into_iter()
        .filter_map(|handle| map.remove(&handle))
        .collect()
}

/// Sign out of an account's connections and stop its watcher.
async fn close_account(account: Arc<Account>) {
    account.stop_watching();
    for connection in [&account.session, &account.downloads] {
        if let Some(mut session) = connection.slot.lock().await.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), session.logout()).await;
        }
    }
}

#[derive(Default)]
pub struct MailState {
    accounts: Mutex<HashMap<String, Arc<Account>>>,
    /// Outgoing servers, by handle. A send connects, sends and disconnects,
    /// so only the settings are kept.
    senders: Mutex<HashMap<String, Arc<smtp::SmtpSettings>>>,
    sign_ins: StdMutex<VecDeque<Instant>>,
    names_not_found: StdMutex<VecDeque<Instant>>,
    sends: StdMutex<VecDeque<Instant>>,
    lookups: StdMutex<VecDeque<Instant>>,
    counter: AtomicU64,
    /// Told when a sign-in page is opened, so that one still waiting for its
    /// answer gives up: there is one at a time.
    signing_in: Notify,
    /// Calendar and contacts servers, by handle (dav.rs).
    davs: Mutex<HashMap<String, DavEntry>>,
}

/// Refuse when `per_minute` events happened in the last minute. With
/// `count`, this one is counted too.
fn limit(
    recent: &StdMutex<VecDeque<Instant>>,
    per_minute: usize,
    refusal: &str,
    count: bool,
) -> Result<(), MailError> {
    let mut recent = recent.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    while recent
        .front()
        .is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60))
    {
        recent.pop_front();
    }
    if recent.len() >= per_minute {
        return Err(MailError::new("rate", refusal));
    }
    if count {
        recent.push_back(now);
    }
    Ok(())
}

/// Count one more event in the last minute, or refuse it.
fn allow(
    recent: &StdMutex<VecDeque<Instant>>,
    per_minute: usize,
    refusal: &str,
) -> Result<(), MailError> {
    limit(recent, per_minute, refusal, true)
}

const TOO_MANY_SIGN_INS: &str = "Too many sign-in attempts. Wait a minute and try again.";

impl MailState {
    /// Count a sign-in page being opened. Every one counts: each opens the
    /// user's browser.
    fn note_sign_in(&self) -> Result<(), MailError> {
        allow(&self.sign_ins, SIGN_INS_PER_MINUTE, TOO_MANY_SIGN_INS)
    }

    /// Run a sign-in with a password or token, refused when too many failed
    /// in the last minute. Only failures count: the limit is there so a page
    /// cannot guess passwords or probe servers through the engine, and
    /// counting every sign-in refused a cold start with several accounts,
    /// each opening mail, calendar and contacts.
    async fn sign_in<T>(
        &self,
        attempt: impl std::future::Future<Output = Result<T, MailError>>,
    ) -> Result<T, MailError> {
        limit(
            &self.sign_ins,
            SIGN_INS_PER_MINUTE,
            TOO_MANY_SIGN_INS,
            false,
        )?;
        limit(
            &self.names_not_found,
            NAMES_NOT_FOUND_PER_MINUTE,
            TOO_MANY_SIGN_INS,
            false,
        )?;
        let result = attempt.await;
        if let Err(err) = &result {
            // A name that could not be looked up reached no server. It is
            // what every account answers with while the computer is offline,
            // and counted with the rest it refused the sign-ins that
            // followed once the network was back. It has a larger allowance
            // of its own, so a page still cannot look up names without end.
            let recent = if err.kind == "dns" {
                &self.names_not_found
            } else {
                &self.sign_ins
            };
            recent
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push_back(Instant::now());
        }
        result
    }

    fn note_send(&self) -> Result<(), MailError> {
        allow(
            &self.sends,
            SENDS_PER_MINUTE,
            "Too many messages in a minute. Wait a moment and try again.",
        )
    }

    /// Remember an outgoing server, or return the handle it already has.
    async fn open_sender(&self, smtp: smtp::SmtpSettings) -> Result<String, MailError> {
        smtp.validate()?;
        let mut senders = self.senders.lock().await;
        if let Some(handle) = handle_with(&senders, |open| **open == smtp) {
            return Ok(handle);
        }
        take_where(&mut senders, |open| open.same_login(&smtp));
        if senders.len() >= MAX_ACCOUNTS {
            return Err(MailError::new("rate", "Too many accounts are connected"));
        }
        let handle = self.new_handle();
        senders.insert(handle.clone(), Arc::new(smtp));
        Ok(handle)
    }

    fn new_handle(&self) -> String {
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("mail-{n}-{nanos:x}")
    }

    async fn dav(&self, handle: &str) -> Result<Arc<dav::DavAccount>, MailError> {
        self.davs
            .lock()
            .await
            .get(handle)
            .map(|entry| entry.account.clone())
            .ok_or_else(|| MailError::new("handle", "This calendar server is not connected"))
    }

    async fn account(&self, handle: &str) -> Result<Arc<Account>, MailError> {
        self.accounts
            .lock()
            .await
            .get(handle)
            .cloned()
            .ok_or_else(|| MailError::new("handle", "This account is not connected"))
    }
}

/// Run one operation on the account's connection. A connection that has gone
/// away is replaced and the operation tried once more; that is only right for
/// operations that are safe to repeat (reads, flag changes, deletes by UID).
///
/// `once` is for operations that must not run twice: saving a message
/// (APPEND) and moving messages. If the reply to one of those is lost, the
/// server may well have done it, and running it again saves a second copy or
/// finds nothing left to move. So a connection that sat unused is checked
/// with NOOP first (a socket that died while the computer slept is replaced
/// before anything is sent), and a failure after the command went out is
/// reported as "unconfirmed" instead of being tried again. The app then reads
/// the folder to see what happened.
macro_rules! with_session {
    ($account:expr, |$session:ident| $body:expr) => {
        with_session!(@on $account.session, $account, false, |$session| $body)
    };
    // The same, on the connection kept for downloads.
    (downloads $account:expr, |$session:ident| $body:expr) => {
        with_session!(@on $account.downloads, $account, false, |$session| $body)
    };
    (once $account:expr, |$session:ident| $body:expr) => {
        with_session!(@on $account.session, $account, true, |$session| $body)
    };
    (@on $connection:expr, $account:expr, $once:expr, |$session:ident| $body:expr) => {{
        let connection = &$connection;
        let mut guard = connection.slot.lock().await;
        let mut retried = false;
        loop {
            let check_after = if $once {
                CHECK_AFTER_IDLE_ONCE
            } else {
                CHECK_AFTER_IDLE
            };
            if guard.is_some() && connection.idle_for() > check_after {
                let session = guard.as_mut().expect("checked just above");
                if !imap::still_there(session).await {
                    *guard = None;
                }
            }
            if guard.is_none() {
                *guard = Some(
                    $account
                        .refused
                        .sign_in(imap::login(&$account.settings))
                        .await?,
                );
            }
            let $session = guard.as_mut().expect("session was just set");
            match $body.await {
                Ok(value) => {
                    // Done, but a step after the work lost the connection.
                    if guard.as_ref().is_some_and(|s| s.is_broken()) {
                        *guard = None;
                    } else {
                        connection.touch();
                    }
                    break Ok(value);
                }
                Err(err) => {
                    let err: MailError = err;
                    // A TLS failure in the middle of a command (a broken
                    // record) leaves the connection as unusable as a lost
                    // one; sign-in problems with certificates come up in
                    // login above, not here.
                    if err.is_connection() || err.kind == "tls" {
                        *guard = None;
                        if $once {
                            break Err(MailError::unconfirmed(&err));
                        }
                        if !retried {
                            retried = true;
                            continue;
                        }
                    }
                    break Err(err);
                }
            }
        }
    }};
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DavOpened {
    handle: String,
    #[serde(flatten)]
    found: dav::Found,
}

/// What each command does, apart from who may ask. The desktop app's
/// commands (window.rs) and the browser extension's host (host.rs) both end
/// here.
impl MailState {
    /// `open` shows the provider's sign-in page to the user.
    pub(super) async fn oauth_sign_in(
        &self,
        provider: String,
        access: Vec<String>,
        open: impl FnOnce(&str) -> Result<(), MailError>,
    ) -> Result<oauth::Tokens, MailError> {
        let provider = oauth::provider(&provider)
            .ok_or_else(|| MailError::input("That sign-in is not available in this build"))?
            .asking_also(&provider, &access)?;
        self.newest_sign_in(provider, open).await
    }

    /// Sign in with `provider`, in place of a sign-in still waiting. Its page
    /// may have been closed or cancelled, which nothing tells the engine, and
    /// it would hold up another try until it timed out.
    async fn newest_sign_in(
        &self,
        provider: oauth::Provider,
        open: impl FnOnce(&str) -> Result<(), MailError>,
    ) -> Result<oauth::Tokens, MailError> {
        use futures_util::future::{select, Either};

        self.note_sign_in()?;
        self.signing_in.notify_waiters();
        let replaced = std::pin::pin!(self.signing_in.notified());
        let signed_in = std::pin::pin!(async {
            let pending = oauth::begin(provider).await?;
            open(&pending.url)?;
            oauth::finish(pending, oauth::SIGN_IN_TIMEOUT).await
        });
        match select(signed_in, replaced).await {
            Either::Left((result, _)) => result,
            Either::Right(_) => Err(MailError::new(
                "cancelled",
                "Another sign-in was started in its place",
            )),
        }
    }

    pub(super) async fn mail_watch(
        &self,
        notify: watch::Notify,
        handle: String,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        // The app asks again on every sync. After a refused password each ask
        // started a watcher that signed in once more, so the password was tried
        // on every sync until the account was locked.
        if let Some(refused) = account.refused.get() {
            return Err(refused);
        }
        let mut watcher = account.watcher.lock().unwrap_or_else(|e| e.into_inner());
        // A watcher that stopped (the server has no IDLE, or the account was
        // opened again after a refusal) leaves its finished task here. Asking
        // again starts a new one, so the app can turn watching back on without a
        // restart.
        if watcher
            .as_ref()
            .is_none_or(|task| task.inner().is_finished())
        {
            *watcher = Some(rt::spawn(watch::run(
                notify,
                handle,
                account.settings.clone(),
                account.refused.clone(),
                false,
            )));
        }
        Ok(())
    }

    pub(super) async fn mail_reconnect(&self, notify: watch::Notify) -> Result<(), MailError> {
        let accounts: Vec<(String, Arc<Account>)> = self
            .accounts
            .lock()
            .await
            .iter()
            .map(|(handle, account)| (handle.clone(), account.clone()))
            .collect();
        for (handle, account) in accounts {
            for connection in [&account.session, &account.downloads] {
                if let Ok(mut slot) = connection.slot.try_lock() {
                    // Dropped, not logged out: the socket is probably dead.
                    slot.take();
                }
            }
            let mut watcher = account.watcher.lock().unwrap_or_else(|e| e.into_inner());
            // A watcher that ended (refused password) stays ended: restarting it
            // would sign in again with the same password.
            let running = watcher
                .as_ref()
                .is_some_and(|task| !task.inner().is_finished());
            if running {
                if let Some(task) = watcher.take() {
                    task.abort();
                }
                *watcher = Some(rt::spawn(watch::run(
                    notify.clone(),
                    handle,
                    account.settings.clone(),
                    account.refused.clone(),
                    true,
                )));
            }
        }
        // Calendar and contacts connections kept between requests.
        for entry in self.davs.lock().await.values() {
            entry.account.close_kept_connections();
        }
        Ok(())
    }

    pub(super) async fn mail_autoconfig(
        &self,
        email: String,
    ) -> Result<Option<autoconfig::Found>, MailError> {
        if autoconfig::split_address(&email).is_none() {
            return Err(MailError::input("Enter your full email address first"));
        }
        allow(
            &self.lookups,
            LOOKUPS_PER_MINUTE,
            "Too many lookups. Wait a minute and try again.",
        )?;
        Ok(autoconfig::find(&email, &autoconfig::Live::new()).await)
    }

    pub(super) async fn mail_route(&self, email: String) -> Result<autoconfig::Route, MailError> {
        if autoconfig::split_address(&email).is_none() {
            return Err(MailError::input("Enter your full email address first"));
        }
        allow(
            &self.lookups,
            LOOKUPS_PER_MINUTE,
            "Too many lookups. Wait a minute and try again.",
        )?;
        Ok(autoconfig::route(&email, &autoconfig::Live::new()).await)
    }

    pub(super) async fn mail_diagnose(
        &self,
        target: diagnose::Target,
    ) -> Result<diagnose::Report, MailError> {
        allow(
            &self.lookups,
            LOOKUPS_PER_MINUTE,
            "Too many checks. Wait a minute and try again.",
        )?;
        Ok(diagnose::check(&target).await)
    }

    pub(super) async fn oauth_refresh(
        &self,
        provider: String,
        refresh_token: String,
    ) -> Result<oauth::Tokens, MailError> {
        let provider = oauth::provider(&provider)
            .ok_or_else(|| MailError::input("That sign-in is not available in this build"))?;
        if refresh_token.is_empty() || refresh_token.chars().any(|c| c.is_control()) {
            return Err(MailError::input("The saved sign-in is not valid"));
        }
        self.sign_in(oauth::refresh(&provider, &refresh_token))
            .await
    }

    pub(super) async fn mail_test(&self, imap: ImapSettings) -> Result<(), MailError> {
        let mut session = self.sign_in(imap::login(&imap)).await?;
        let _ = tokio::time::timeout(Duration::from_secs(5), session.logout()).await;
        Ok(())
    }

    pub(super) async fn mail_open(&self, imap: ImapSettings) -> Result<String, MailError> {
        // An entry whose password was refused is not handed out again: opening
        // the account is how the user tries again, and that signs in afresh.
        if let Some(handle) = handle_with(&*self.accounts.lock().await, |open| {
            open.settings == imap && open.refused.get().is_none()
        }) {
            return Ok(handle);
        }
        let session = self.sign_in(imap::login(&imap)).await?;
        let (handle, replaced) = {
            let mut accounts = self.accounts.lock().await;
            let replaced = take_where(&mut accounts, |open| open.settings.same_login(&imap));
            if accounts.len() >= MAX_ACCOUNTS {
                return Err(MailError::new("rate", "Too many accounts are connected"));
            }
            let handle = self.new_handle();
            accounts.insert(
                handle.clone(),
                Arc::new(Account {
                    settings: imap,
                    session: Connection::new(Some(session)),
                    downloads: Connection::new(None),
                    counter: imap::ChangeCounter::default(),
                    plain_list: std::sync::atomic::AtomicBool::new(false),
                    watcher: StdMutex::new(None),
                    refused: Arc::new(Refusal::default()),
                }),
            );
            (handle, replaced)
        };
        for account in replaced {
            close_account(account).await;
        }
        Ok(handle)
    }

    pub(super) async fn mail_close(&self, handle: String) -> Result<(), MailError> {
        let account = self.accounts.lock().await.remove(&handle);
        if let Some(account) = account {
            close_account(account).await;
        }
        Ok(())
    }

    pub(super) async fn imap_folders(
        &self,
        handle: String,
    ) -> Result<Vec<imap::Folder>, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::folders(s, &account.plain_list))
    }

    pub(super) async fn imap_all_uids(
        &self,
        handle: String,
        folder: String,
    ) -> Result<imap::AllUids, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::all_uids(s, &folder))
    }

    pub(super) async fn imap_status(
        &self,
        handle: String,
        folder: String,
    ) -> Result<imap::Counts, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::status(s, &folder))
    }

    pub(super) async fn imap_rows(
        &self,
        handle: String,
        folder: String,
        page: u32,
        limit: u32,
    ) -> Result<imap::Page, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::rows(
            s,
            &folder,
            page,
            limit,
            &account.counter
        ))
    }

    pub(super) async fn imap_rows_for(
        &self,
        handle: String,
        folder: String,
        uids: Vec<u32>,
    ) -> Result<imap::Page, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::rows_for(s, &folder, &uids))
    }

    pub(super) async fn imap_header_fields(
        &self,
        handle: String,
        folder: String,
        uids: Vec<u32>,
        names: Vec<String>,
    ) -> Result<Vec<imap::HeaderFields>, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::header_fields(s, &folder, &uids, &names))
    }

    pub(super) async fn imap_search(
        &self,
        handle: String,
        folder: String,
        query: imap::SearchQuery,
    ) -> Result<imap::Found, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::search(s, &folder, &query))
    }

    pub(super) async fn imap_storage(
        &self,
        handle: String,
    ) -> Result<Option<imap::Storage>, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::storage(s))
    }

    pub(super) async fn imap_changes(
        &self,
        handle: String,
        folder: String,
        since: String,
    ) -> Result<Option<imap::Changes>, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| imap::changes(
            s,
            &folder,
            &since,
            &account.counter
        ))
    }

    pub(super) async fn imap_row(
        &self,
        handle: String,
        folder: String,
        uid: u32,
        uid_validity: Option<u32>,
    ) -> Result<Option<imap::Row>, MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            imap::row(s, &folder, uid).await
        })
    }

    pub(super) async fn imap_raw(
        &self,
        handle: String,
        folder: String,
        uid: u32,
        uid_validity: Option<u32>,
    ) -> Result<Vec<u8>, MailError> {
        let account = self.account(&handle).await?;
        let bytes: Option<Vec<u8>> = with_session!(downloads account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            imap::raw(s, &folder, uid).await
        })?;
        bytes.ok_or_else(|| MailError::new("missing", "The message is no longer on the server"))
    }

    pub(super) async fn imap_message(
        &self,
        handle: String,
        folder: String,
        uid: u32,
        uid_validity: Option<u32>,
    ) -> Result<Vec<u8>, MailError> {
        let account = self.account(&handle).await?;
        let read: Option<lean::Read> = with_session!(account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            lean::lean_or_whole(s, &folder, uid).await
        })?;
        let bytes = match read {
            Some(lean::Read::Bytes(bytes)) => Some(bytes),
            Some(lean::Read::Whole) => with_session!(downloads account, |s| async {
                imap::check_validity(s, &folder, uid_validity).await?;
                imap::raw(s, &folder, uid).await
            })?,
            None => None,
        };
        bytes.ok_or_else(|| MailError::new("missing", "The message is no longer on the server"))
    }

    pub(super) async fn imap_part(
        &self,
        handle: String,
        folder: String,
        uid: u32,
        section: String,
        uid_validity: Option<u32>,
    ) -> Result<Vec<u8>, MailError> {
        let account = self.account(&handle).await?;
        let bytes: Option<Vec<u8>> = with_session!(downloads account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            lean::part(s, &folder, uid, &section).await
        })?;
        bytes.ok_or_else(|| MailError::new("missing", "The attachment is no longer on the server"))
    }

    pub(super) async fn imap_delete(
        &self,
        handle: String,
        folder: String,
        uid: u32,
        uid_validity: Option<u32>,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            imap::delete_message(s, &folder, uid).await
        })
    }

    pub(super) async fn imap_store_many(
        &self,
        handle: String,
        folder: String,
        uids: Vec<u32>,
        add: Vec<String>,
        remove: Vec<String>,
        uid_validity: Option<u32>,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            imap::store_many(s, &folder, &uids, &add, &remove).await
        })
    }

    pub(super) async fn imap_move_many(
        &self,
        handle: String,
        folder: String,
        uids: Vec<u32>,
        destination: String,
        uid_validity: Option<u32>,
    ) -> Result<Vec<imap::Moved>, MailError> {
        let account = self.account(&handle).await?;
        with_session!(once account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            imap::move_many(s, &folder, &uids, &destination).await
        })
    }

    pub(super) async fn imap_delete_many(
        &self,
        handle: String,
        folder: String,
        uids: Vec<u32>,
        uid_validity: Option<u32>,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        with_session!(account, |s| async {
            imap::check_validity(s, &folder, uid_validity).await?;
            imap::delete_many(s, &folder, &uids).await
        })
    }

    pub(super) async fn imap_append(
        &self,
        handle: String,
        folder: String,
        flags: Vec<String>,
        message: String,
        received: Option<i64>,
    ) -> Result<Option<imap::Located>, MailError> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(message.as_bytes())
            .map_err(|_| MailError::input("The message could not be read"))?;
        if bytes.is_empty() || bytes.len() > MAX_APPEND_BYTES {
            return Err(MailError::input("The message is empty or too large"));
        }
        let account = self.account(&handle).await?;
        with_session!(once account, |s| imap::append_dated(
            s, &folder, &flags, received, &bytes
        ))
    }

    pub(super) async fn imap_create_folder(
        &self,
        handle: String,
        path: String,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        // Sent once: tried again after it worked, the server says the folder
        // exists and a folder that was made is reported as an error. When the
        // answer was lost, the folder list says whether it was made.
        match with_session!(once account, |s| imap::create_folder(s, &path)) {
            Err(err) if err.kind == "unconfirmed" => {
                if with_session!(account, |s| imap::folder_listed(s, &path))? {
                    Ok(())
                } else {
                    with_session!(once account, |s| imap::create_folder(s, &path))
                }
            }
            done => done,
        }
    }

    pub(super) async fn imap_rename_folder(
        &self,
        handle: String,
        from: String,
        to: String,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        // Sent once, as creating a folder is.
        match with_session!(once account, |s| imap::rename_folder(s, &from, &to)) {
            Err(err) if err.kind == "unconfirmed" => {
                let old_there = with_session!(account, |s| imap::folder_listed(s, &from))?;
                let new_there = with_session!(account, |s| imap::folder_listed(s, &to))?;
                match (old_there, new_there) {
                    (false, true) => Ok(()),
                    (true, false) => {
                        with_session!(once account, |s| imap::rename_folder(s, &from, &to))
                    }
                    _ => Err(err),
                }
            }
            done => done,
        }
    }

    pub(super) async fn imap_delete_folder(
        &self,
        handle: String,
        path: String,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        // Sent once, as creating a folder is.
        match with_session!(once account, |s| imap::delete_folder(s, &path)) {
            Err(err) if err.kind == "unconfirmed" => {
                if with_session!(account, |s| imap::folder_listed(s, &path))? {
                    with_session!(once account, |s| imap::delete_folder(s, &path))
                } else {
                    Ok(())
                }
            }
            done => done,
        }
    }

    pub(super) async fn sieve_list(&self, handle: String) -> Result<sieve::Listing, MailError> {
        let account = self.account(&handle).await?;
        self.sign_in(sieve::list(&account.settings)).await
    }

    pub(super) async fn sieve_read(
        &self,
        handle: String,
        name: String,
    ) -> Result<String, MailError> {
        let account = self.account(&handle).await?;
        self.sign_in(sieve::read(&account.settings, &name)).await
    }

    pub(super) async fn sieve_save(
        &self,
        handle: String,
        name: String,
        content: String,
        activate: bool,
    ) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        self.sign_in(sieve::save(&account.settings, &name, &content, activate))
            .await
    }

    pub(super) async fn sieve_delete(&self, handle: String, name: String) -> Result<(), MailError> {
        let account = self.account(&handle).await?;
        self.sign_in(sieve::delete(&account.settings, &name)).await
    }

    pub(super) async fn smtp_test(&self, smtp: smtp::SmtpSettings) -> Result<(), MailError> {
        self.sign_in(smtp::test(&smtp)).await
    }

    pub(super) async fn smtp_open(&self, smtp: smtp::SmtpSettings) -> Result<String, MailError> {
        self.open_sender(smtp).await
    }

    pub(super) async fn smtp_close(&self, handle: String) -> Result<(), MailError> {
        self.senders.lock().await.remove(&handle);
        Ok(())
    }

    pub(super) async fn smtp_send(
        &self,
        handle: String,
        from: String,
        recipients: Vec<String>,
        message: String,
    ) -> Result<(), MailError> {
        let settings = self
            .senders
            .lock()
            .await
            .get(&handle)
            .cloned()
            .ok_or_else(|| MailError::new("handle", "This account is not connected"))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(message.as_bytes())
            .map_err(|_| MailError::input("The message could not be read"))?;
        if bytes.is_empty() || bytes.len() > MAX_APPEND_BYTES {
            return Err(MailError::input("The message is empty or too large"));
        }
        self.note_send()?;
        smtp::send(&settings, &from, &recipients, &bytes).await
    }

    pub(super) async fn dav_autoconfig(
        &self,
        email: String,
    ) -> Result<Option<autoconfig::DavFound>, MailError> {
        if autoconfig::split_address(&email).is_none() {
            return Err(MailError::input("Enter your full email address first"));
        }
        allow(
            &self.lookups,
            LOOKUPS_PER_MINUTE,
            "Too many lookups. Wait a minute and try again.",
        )?;
        Ok(autoconfig::find_dav(&email, &autoconfig::Live::new()).await)
    }

    pub(super) async fn dav_test(&self, dav: dav::DavSettings) -> Result<dav::Found, MailError> {
        Ok(self
            .sign_in(dav::discover(&dav, dav::connect_for(&dav), None))
            .await?
            .found())
    }

    pub(super) async fn dav_open(
        &self,
        dav: dav::DavSettings,
        kind: dav::Kind,
    ) -> Result<DavOpened, MailError> {
        {
            let davs = self.davs.lock().await;
            let same = |open: &DavEntry| open.kind == kind && open.settings == dav;
            if let Some(handle) = handle_with(&davs, same) {
                let found = davs[&handle].account.found();
                return Ok(DavOpened { handle, found });
            }
        }
        let account = self
            .sign_in(dav::discover(&dav, dav::connect_for(&dav), Some(kind)))
            .await?;
        let found = account.found();
        let mut davs = self.davs.lock().await;
        take_where(&mut davs, |open| {
            open.kind == kind
                && open.settings.url == dav.url
                && open.settings.username == dav.username
        });
        if davs.len() >= MAX_ACCOUNTS {
            return Err(MailError::new("rate", "Too many accounts are connected"));
        }
        let handle = self.new_handle();
        davs.insert(
            handle.clone(),
            DavEntry {
                settings: dav,
                kind,
                account: Arc::new(account),
            },
        );
        Ok(DavOpened { handle, found })
    }

    pub(super) async fn dav_close(&self, handle: String) -> Result<(), MailError> {
        self.davs.lock().await.remove(&handle);
        Ok(())
    }

    pub(super) async fn dav_collections(
        &self,
        handle: String,
        kind: dav::Kind,
    ) -> Result<Vec<dav::Collection>, MailError> {
        self.dav(&handle).await?.collections(kind).await
    }

    pub(super) async fn dav_changes(
        &self,
        handle: String,
        kind: dav::Kind,
        href: String,
        token: Option<String>,
    ) -> Result<dav::Changes, MailError> {
        self.dav(&handle)
            .await?
            .changes(kind, &href, token.as_deref())
            .await
    }

    pub(super) async fn dav_get(
        &self,
        handle: String,
        kind: dav::Kind,
        collection: String,
        hrefs: Vec<String>,
    ) -> Result<Vec<dav::Fetched>, MailError> {
        self.dav(&handle)
            .await?
            .get(kind, &collection, &hrefs)
            .await
    }

    pub(super) async fn dav_put(
        &self,
        handle: String,
        kind: dav::Kind,
        href: String,
        data: String,
        etag: Option<String>,
    ) -> Result<Option<String>, MailError> {
        if data.is_empty() || data.len() > MAX_APPEND_BYTES {
            return Err(MailError::input("The item is empty or too large"));
        }
        self.dav(&handle).await?.put(kind, &href, data, etag).await
    }

    pub(super) async fn dav_delete(
        &self,
        handle: String,
        kind: dav::Kind,
        href: String,
        etag: String,
    ) -> Result<(), MailError> {
        self.dav(&handle).await?.delete(kind, &href, etag).await
    }

    pub(super) async fn dav_create_calendar(
        &self,
        handle: String,
        href: String,
        name: String,
        color: Option<String>,
    ) -> Result<(), MailError> {
        self.dav(&handle)
            .await?
            .create_calendar(&href, &name, color.as_deref())
            .await
    }

    pub(super) async fn dav_create_address_book(
        &self,
        handle: String,
        href: String,
        name: String,
    ) -> Result<(), MailError> {
        self.dav(&handle)
            .await?
            .create_address_book(&href, &name)
            .await
    }

    pub(super) async fn dav_delete_collection(
        &self,
        handle: String,
        kind: dav::Kind,
        href: String,
    ) -> Result<(), MailError> {
        self.dav(&handle)
            .await?
            .delete_collection(kind, &href)
            .await
    }

    pub(super) async fn dav_set_property(
        &self,
        handle: String,
        kind: dav::Kind,
        href: String,
        property: String,
        value: Option<String>,
    ) -> Result<(), MailError> {
        self.dav(&handle)
            .await?
            .set_property(kind, &href, &property, value.as_deref())
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sender(username: &str, password: &str) -> smtp::SmtpSettings {
        smtp::SmtpSettings {
            host: "smtp.example.com".into(),
            port: 465,
            security: imap::Security::Tls,
            username: username.into(),
            password: password.into(),
            auth: imap::Auth::Password,
            allow_local: false,
            trusted_cert: None,
        }
    }

    #[test]
    fn reopening_the_same_server_gives_the_same_handle() {
        rt::block_on(async {
            let state = MailState::default();
            let first = state.open_sender(sender("ana", "one")).await.unwrap();
            // More reloads than the account limit: none of them is refused.
            for _ in 0..MAX_ACCOUNTS + 4 {
                assert_eq!(
                    state.open_sender(sender("ana", "one")).await.unwrap(),
                    first
                );
            }
            assert_eq!(state.senders.lock().await.len(), 1);
        });
    }

    #[test]
    fn a_new_password_for_the_same_login_replaces_the_old_one() {
        rt::block_on(async {
            let state = MailState::default();
            let old = state.open_sender(sender("ana", "one")).await.unwrap();
            let new = state.open_sender(sender("ana", "two")).await.unwrap();
            assert_ne!(old, new);
            let senders = state.senders.lock().await;
            assert!(
                !senders.contains_key(&old),
                "the old password is still kept"
            );
            assert_eq!(senders[&new].password, "two");
        });
    }

    #[test]
    fn another_login_on_the_same_server_is_kept_apart() {
        rt::block_on(async {
            let state = MailState::default();
            let ana = state.open_sender(sender("ana", "one")).await.unwrap();
            let ben = state.open_sender(sender("ben", "one")).await.unwrap();
            assert_ne!(ana, ben);
            assert_eq!(state.senders.lock().await.len(), 2);
        });
    }

    #[test]
    fn the_same_login_ignores_the_case_of_the_host() {
        let mut other = sender("ana", "two");
        other.host = "SMTP.Example.com".into();
        assert!(sender("ana", "one").same_login(&other));
        other.port = 587;
        assert!(!sender("ana", "one").same_login(&other));
    }

    #[test]
    fn sign_ins_are_limited_per_minute() {
        let state = MailState::default();
        for _ in 0..SIGN_INS_PER_MINUTE {
            assert!(state.note_sign_in().is_ok());
        }
        assert_eq!(state.note_sign_in().unwrap_err().kind, "rate");
    }

    #[tokio::test]
    async fn a_new_sign_in_takes_the_place_of_one_still_waiting() {
        let state = Arc::new(MailState::default());
        let start = || {
            let (opened, page) = tokio::sync::oneshot::channel();
            let state = state.clone();
            let task = tokio::spawn(async move {
                let provider = oauth::test_provider(8085, "app", "alice@example.com");
                state
                    .newest_sign_in(provider, |url| {
                        let _ = opened.send(url.to_string());
                        Ok(())
                    })
                    .await
            });
            (task, page)
        };
        let soon = Duration::from_secs(5);
        let (first, page) = start();
        page.await.expect("the first page opens");
        // Its tab was closed. The next try opens a page of its own at once.
        let (second, page) = start();
        page.await.expect("the second page opens");
        let first = tokio::time::timeout(soon, first).await.unwrap().unwrap();
        assert_eq!(first.err().unwrap().kind, "cancelled");
        assert!(!second.is_finished());
        second.abort();
    }

    #[tokio::test]
    async fn only_failed_sign_ins_count() {
        let state = MailState::default();
        for _ in 0..SIGN_INS_PER_MINUTE * 3 {
            assert!(state
                .sign_in(async { Ok::<_, MailError>(()) })
                .await
                .is_ok());
        }
        for _ in 0..SIGN_INS_PER_MINUTE {
            let failed = state
                .sign_in(async { Err::<(), _>(MailError::new("auth", "no")) })
                .await;
            assert_eq!(failed.unwrap_err().kind, "auth");
        }
        let refused = state.sign_in(async { Ok::<_, MailError>(()) }).await;
        assert_eq!(refused.unwrap_err().kind, "rate");
    }

    #[tokio::test]
    async fn being_offline_does_not_use_up_the_sign_ins() {
        let state = MailState::default();
        let offline = || async { Err::<(), _>(MailError::new("dns", "no such name")) };
        // Every account's first sign-in while the computer is offline.
        for _ in 0..SIGN_INS_PER_MINUTE * 3 {
            assert_eq!(state.sign_in(offline()).await.unwrap_err().kind, "dns");
        }
        // Back online: the sign-ins go through.
        assert!(state
            .sign_in(async { Ok::<_, MailError>(()) })
            .await
            .is_ok());
        // Names cannot be looked up without end either.
        for _ in SIGN_INS_PER_MINUTE * 3..NAMES_NOT_FOUND_PER_MINUTE {
            assert_eq!(state.sign_in(offline()).await.unwrap_err().kind, "dns");
        }
        assert_eq!(state.sign_in(offline()).await.unwrap_err().kind, "rate");
    }

    #[tokio::test]
    async fn a_server_that_was_reached_and_did_not_answer_still_counts() {
        let state = MailState::default();
        for _ in 0..SIGN_INS_PER_MINUTE {
            let _ = state
                .sign_in(async { Err::<(), _>(MailError::timeout("connecting")) })
                .await;
        }
        let refused = state.sign_in(async { Ok::<_, MailError>(()) }).await;
        assert_eq!(refused.unwrap_err().kind, "rate");
    }

    #[test]
    fn an_old_attempt_stops_counting() {
        let state = MailState::default();
        {
            let mut recent = state.sign_ins.lock().unwrap();
            for _ in 0..SIGN_INS_PER_MINUTE {
                recent.push_back(Instant::now() - Duration::from_secs(61));
            }
        }
        assert!(state.note_sign_in().is_ok());
    }

    #[test]
    fn sends_are_limited_per_minute() {
        let state = MailState::default();
        for _ in 0..SENDS_PER_MINUTE {
            assert!(state.note_send().is_ok());
        }
        assert_eq!(state.note_send().unwrap_err().kind, "rate");
        // Sign-ins are counted on their own.
        assert!(state.note_sign_in().is_ok());
    }

    #[tokio::test]
    async fn a_refused_password_is_not_tried_again() {
        let refusal = Refusal::default();
        let tries = AtomicU64::new(0);
        let attempt = || async {
            tries.fetch_add(1, Ordering::Relaxed);
            Err::<(), _>(MailError::new("auth", "AUTHENTICATIONFAILED"))
        };
        assert_eq!(refusal.sign_in(attempt()).await.unwrap_err().kind, "auth");
        // The inbox watcher, the timer, prefetching: none of them reach the server.
        for _ in 0..5 {
            let again = refusal.sign_in(attempt()).await.unwrap_err();
            assert_eq!(again.kind, "auth");
            assert_eq!(again.message, "AUTHENTICATIONFAILED");
        }
        assert_eq!(tries.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn a_network_failure_is_tried_again() {
        let refusal = Refusal::default();
        let lost = refusal
            .sign_in(async { Err::<(), _>(MailError::new("network", "unreachable")) })
            .await;
        assert_eq!(lost.unwrap_err().kind, "network");
        // Nor is a server that is only refusing for now.
        let busy = refusal
            .sign_in(async { Err::<(), _>(MailError::new("busy", "UNAVAILABLE")) })
            .await;
        assert_eq!(busy.unwrap_err().kind, "busy");
        assert!(refusal
            .sign_in(async { Ok::<_, MailError>(()) })
            .await
            .is_ok());
        assert!(refusal.get().is_none());
    }

    #[test]
    fn time_asleep_counts_as_idle() {
        let used = LastUsed::now();
        // Awake for 5 seconds, asleep for 8 hours: Instant saw only the 5.
        let awake = used.instant + Duration::from_secs(5);
        let wall = used.wall + Duration::from_secs(8 * 60 * 60);
        assert_eq!(used.elapsed(awake, wall), Duration::from_secs(8 * 60 * 60));
        assert!(used.elapsed(awake, wall) > CHECK_AFTER_IDLE);
    }

    #[test]
    fn a_clock_set_back_does_not_hide_idle_time() {
        let used = LastUsed::now();
        let awake = used.instant + Duration::from_secs(120);
        let wall = used.wall - Duration::from_secs(60 * 60);
        assert_eq!(used.elapsed(awake, wall), Duration::from_secs(120));
    }

    #[test]
    fn handles_are_not_reused() {
        let state = MailState::default();
        assert_ne!(state.new_handle(), state.new_handle());
    }

    #[test]
    fn an_error_message_is_redacted() {
        let err = MailError::new("auth", "LOGIN failed for alice@example.com");
        assert!(!err.message.contains("alice@example.com"));
    }
}
