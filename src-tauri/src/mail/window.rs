//! The mail commands as the app's windows call them (lib.rs
//! `invoke_handler`). Each one checks who is asking and hands the work to
//! `MailState`, which the browser extension's host and the terminal client's
//! engine (host.rs) reach the same way.

use std::sync::Arc;

use tauri::{Manager, State, WebviewWindow};

#[cfg(mobile)]
use super::background;
use super::imap::ImapSettings;
use super::{
    autoconfig, dav, diagnose, imap, local_hosts, net, oauth, sieve, smtp, watch, DavOpened,
    MailError, MailState,
};

fn main_only(window: &WebviewWindow) -> Result<(), MailError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(MailError::new(
            "forbidden",
            "Mail commands are only available to the main window",
        ))
    }
}

/// Whether this window may use the mail engine, so the app knows whether to
/// offer a custom server. Every desktop build has the engine; an app that
/// has no such command at all (mobile, the web) offers none.
#[tauri::command]
pub fn mail_enabled(window: WebviewWindow) -> bool {
    main_only(&window).is_ok()
}

/// Suggest IMAP and SMTP settings for an address. Answers with nothing when
/// none are published; that is not an error.
#[tauri::command]
pub async fn mail_autoconfig(
    window: WebviewWindow,
    state: State<'_, MailState>,
    email: String,
) -> Result<Option<autoconfig::Found>, MailError> {
    main_only(&window)?;
    state.mail_autoconfig(email).await
}

/// Whether an address's mail is handled by Forward Email, going by its
/// domain's mail exchanger. Asked before the password field is shown, so a
/// password is only ever sent to where it belongs.
#[tauri::command]
pub async fn mail_route(
    window: WebviewWindow,
    state: State<'_, MailState>,
    email: String,
) -> Result<autoconfig::Route, MailError> {
    main_only(&window)?;
    state.mail_route(email).await
}

pub use local_hosts::load as load_local_hosts;

/// Ask the user, in a native dialog, whether the app may connect to `host`
/// on `port`, on this computer or the local network. Returns whether it may.
/// The page calls this after a command was refused with kind "local".
#[tauri::command]
pub async fn mail_allow_local(
    window: WebviewWindow,
    host: String,
    port: u16,
) -> Result<bool, MailError> {
    main_only(&window)?;
    let host = local_hosts::normalize(&host);
    if !net::valid_host(&host) {
        return Err(MailError::input("That is not a valid server name"));
    }
    if port == 0 {
        return Err(MailError::input("That is not a valid port"));
    }
    Ok(local_hosts::ask(window.app_handle(), &host, port).await)
}

/// Ask the user, in a native dialog, whether to use the calendar or contacts
/// server discovery was sent on to (`to`, from an error of kind "moved")
/// instead of the one they entered (`from`). Returns whether to. Only an
/// address the engine just stopped at is asked about.
#[tauri::command]
pub async fn dav_use_moved(
    window: WebviewWindow,
    from: String,
    to: String,
) -> Result<bool, MailError> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    main_only(&window)?;
    if !dav::was_moved_to(&to) {
        return Ok(false);
    }
    let shown = |url: &str| -> String {
        url.parse::<http::Uri>()
            .ok()
            .and_then(|u| u.host().map(str::to_string))
            .unwrap_or_else(|| url.chars().filter(|c| !c.is_control()).take(200).collect())
    };
    let dialog = window
        .app_handle()
        .dialog()
        .message(format!(
            "\u{201c}{}\u{201d} sent the app on to \u{201c}{}\u{201d}, which asks for your \
             password.\n\n\
             Use that server for your calendars and contacts? Your password will be \
             sent to it. Only do this if your provider uses that address.",
            shown(&from),
            shown(&to),
        ))
        .title("Use another server?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Use It".into(),
            "Cancel".into(),
        ));
    // The dialog waits for the user; keep that off the async workers.
    Ok(tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .unwrap_or(false))
}

/// Stop allowing a server on this computer or the local network.
#[tauri::command]
pub async fn mail_forget_local(
    window: WebviewWindow,
    host: String,
    port: u16,
) -> Result<(), MailError> {
    main_only(&window)?;
    local_hosts::forget(window.app_handle(), &host, port);
    Ok(())
}

/// A connection check for one server, stopping before sign-in (diagnose.rs).
/// Counted with the lookups: it reaches whatever host the page names.
#[tauri::command]
pub async fn mail_diagnose(
    window: WebviewWindow,
    state: State<'_, MailState>,
    target: diagnose::Target,
) -> Result<diagnose::Report, MailError> {
    main_only(&window)?;
    state.mail_diagnose(target).await
}

/// The providers this build can sign in with through their own sign-in page.
#[tauri::command]
pub fn oauth_providers(window: WebviewWindow) -> Result<Vec<&'static str>, MailError> {
    main_only(&window)?;
    Ok(oauth::available())
}

/// Open a provider's sign-in page in the user's browser and wait for them to
/// finish. Answers with the tokens and the address that signed in.
#[tauri::command]
pub async fn oauth_sign_in(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, MailState>,
    provider: String,
    // Also the calendar or contacts ("calendar", "contacts"), when the user
    // turns them on for an account that signed in this way.
    access: Option<Vec<String>>,
) -> Result<oauth::Tokens, MailError> {
    use tauri_plugin_opener::OpenerExt;

    main_only(&window)?;
    state
        .oauth_sign_in(provider, access.unwrap_or_default(), |url| {
            app.opener()
                .open_url(url, None::<&str>)
                .map_err(|e| MailError::new("engine", format!("Could not open the browser: {e}")))
        })
        .await
}

/// Trade a refresh token for a new access token. Rejects with kind "auth"
/// when the refresh token no longer works.
#[tauri::command]
pub async fn oauth_refresh(
    window: WebviewWindow,
    state: State<'_, MailState>,
    provider: String,
    refresh_token: String,
) -> Result<oauth::Tokens, MailError> {
    main_only(&window)?;
    state.oauth_refresh(provider, refresh_token).await
}

/// Sign in and out again, to check settings before they are saved.
#[tauri::command]
pub async fn mail_test(
    window: WebviewWindow,
    state: State<'_, MailState>,
    imap: ImapSettings,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.mail_test(imap).await
}

/// Sign in and keep the connection. Returns the handle the other commands take.
#[tauri::command]
pub async fn mail_open(
    window: WebviewWindow,
    state: State<'_, MailState>,
    imap: ImapSettings,
) -> Result<String, MailError> {
    main_only(&window)?;
    state.mail_open(imap).await
}

/// Forget an account's connection and its password.
#[tauri::command]
pub async fn mail_close(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.mail_close(handle).await
}

/// Start telling the main window when the account's inbox changes (the
/// "mail:changed" event). Safe to call again; one watcher runs per account.
#[tauri::command]
pub async fn mail_watch(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, MailState>,
    handle: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.mail_watch(window_notify(app), handle).await
}

/// Start every account's connections afresh, after the computer woke or the
/// network changed. Connections that are not in use are dropped (the next
/// command signs in again), and inbox watchers are restarted and told to
/// report a change, since mail that arrived meanwhile may not have been
/// announced. A connection busy with a command is left to finish or time out.
#[tauri::command]
pub async fn mail_reconnect(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, MailState>,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.mail_reconnect(window_notify(app)).await
}

/// The ways this phone can look for new mail while the app is in the
/// background: a periodic look on both, and on Android a connection kept
/// open by a foreground service.
#[cfg(mobile)]
const BACKGROUND_MODES: &[&str] = if cfg!(target_os = "android") {
    &["off", "periodic", "watch"]
} else {
    &["off", "periodic"]
};

/// Start, change or stop looking for new mail while the app is in the
/// background (background.rs). `config` is the accounts to look at, as JSON:
/// they are checked here, and then kept by the platform's own protected
/// storage, because a run the system starts has no page to ask for them.
/// "off" forgets them again.
#[cfg(mobile)]
#[tauri::command]
pub async fn mail_background_set(
    app: tauri::AppHandle,
    window: WebviewWindow,
    mode: String,
    config: String,
) -> Result<(), MailError> {
    use tauri_plugin_mail_background::MailBackgroundExt;
    main_only(&window)?;
    if !BACKGROUND_MODES.contains(&mode.as_str()) {
        return Err(MailError::input(
            "That way of checking is not available here",
        ));
    }
    let off = mode == "off";
    if !off {
        background::Config::parse(&config)?;
    }
    // Where the list of local servers the user allowed is (local_hosts.rs).
    let dir = app
        .path()
        .app_config_dir()
        .map(|dir| dir.to_string_lossy().into_owned())
        .unwrap_or_default();
    app.mail_background()
        .configure(&mode, if off { "" } else { &config }, &dir)
        .await
        .map_err(|err| MailError::new("engine", err))
}

/// The mode in use, the modes this phone has, and what the system allows.
#[cfg(mobile)]
#[tauri::command]
pub async fn mail_background_status(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<serde_json::Value, MailError> {
    use tauri_plugin_mail_background::MailBackgroundExt;
    main_only(&window)?;
    app.mail_background()
        .status()
        .await
        .map_err(|err| MailError::new("engine", err))
}

/// Open the system's battery settings, where the user can let the app keep
/// its connection while the phone sleeps.
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn mail_background_battery(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<(), MailError> {
    use tauri_plugin_mail_background::MailBackgroundExt;
    main_only(&window)?;
    app.mail_background()
        .open_battery_settings()
        .await
        .map_err(|err| MailError::new("engine", err))
}

/// The engine's entry points for the iOS background refresh.
#[cfg(target_os = "ios")]
pub fn background_engine() -> tauri_plugin_mail_background::Engine {
    tauri_plugin_mail_background::Engine {
        check: background::ios::fe_mail_background_check,
        free: background::ios::fe_mail_background_free,
        stop: background::ios::fe_mail_background_stop,
        plan: background::ios::fe_mail_background_plan,
    }
}

/// Tells the main window, the one allowed to use the mail commands.
fn window_notify(app: tauri::AppHandle) -> watch::Notify {
    use tauri::Emitter;
    Arc::new(move |changed| {
        let _ = app.emit_to("main", watch::CHANGED_EVENT, changed);
    })
}

#[tauri::command]
pub async fn imap_folders(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
) -> Result<Vec<imap::Folder>, MailError> {
    main_only(&window)?;
    state.imap_folders(handle).await
}

/// Every UID in a folder (see imap::all_uids).
#[tauri::command]
pub async fn imap_all_uids(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
) -> Result<imap::AllUids, MailError> {
    main_only(&window)?;
    state.imap_all_uids(handle, folder).await
}

/// One folder's counts (see imap::status).
#[tauri::command]
pub async fn imap_status(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
) -> Result<imap::Counts, MailError> {
    main_only(&window)?;
    state.imap_status(handle, folder).await
}

#[tauri::command]
pub async fn imap_rows(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    page: u32,
    limit: u32,
) -> Result<imap::Page, MailError> {
    main_only(&window)?;
    state.imap_rows(handle, folder, page, limit).await
}

/// The rows of the given messages, at most a page of them.
#[tauri::command]
pub async fn imap_rows_for(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uids: Vec<u32>,
) -> Result<imap::Page, MailError> {
    main_only(&window)?;
    state.imap_rows_for(handle, folder, uids).await
}

/// The UIDs of the messages in a folder that match, newest first.
#[tauri::command]
pub async fn imap_search(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    query: imap::SearchQuery,
) -> Result<imap::Found, MailError> {
    main_only(&window)?;
    state.imap_search(handle, folder, query).await
}

/// The mailbox's storage limit and use, or nothing when the server sets none.
#[tauri::command]
pub async fn imap_storage(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
) -> Result<Option<imap::Storage>, MailError> {
    main_only(&window)?;
    state.imap_storage(handle).await
}

/// What is new or changed in a folder since the change counter `since`.
/// Nothing (null) when the server keeps no counter.
#[tauri::command]
pub async fn imap_changes(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    since: String,
) -> Result<Option<imap::Changes>, MailError> {
    main_only(&window)?;
    state.imap_changes(handle, folder, since).await
}

#[tauri::command]
pub async fn imap_row(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uid: u32,
    uid_validity: Option<u32>,
) -> Result<Option<imap::Row>, MailError> {
    main_only(&window)?;
    state.imap_row(handle, folder, uid, uid_validity).await
}

/// Named header fields of messages in a folder (the table view's header
/// columns), without reading the messages.
#[tauri::command]
pub async fn imap_header_fields(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uids: Vec<u32>,
    names: Vec<String>,
) -> Result<Vec<imap::HeaderFields>, MailError> {
    main_only(&window)?;
    state.imap_header_fields(handle, folder, uids, names).await
}

/// The whole message, as bytes. Rejects with kind "missing" when the folder
/// no longer has it.
#[tauri::command]
pub async fn imap_raw(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uid: u32,
    uid_validity: Option<u32>,
) -> Result<tauri::ipc::Response, MailError> {
    main_only(&window)?;
    state
        .imap_raw(handle, folder, uid, uid_validity)
        .await
        .map(tauri::ipc::Response::new)
}

/// A message to read. A small one comes whole. A large one comes without its
/// attachments, each replaced by a marker (lean.rs), and `imap_part` fetches
/// one when it is opened. Rejects with kind "missing" when it is gone.
#[tauri::command]
pub async fn imap_message(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uid: u32,
    uid_validity: Option<u32>,
) -> Result<tauri::ipc::Response, MailError> {
    main_only(&window)?;
    state
        .imap_message(handle, folder, uid, uid_validity)
        .await
        .map(tauri::ipc::Response::new)
}

/// One part of a message, as bytes still in the part's transfer encoding.
#[tauri::command]
pub async fn imap_part(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uid: u32,
    section: String,
    uid_validity: Option<u32>,
) -> Result<tauri::ipc::Response, MailError> {
    main_only(&window)?;
    state
        .imap_part(handle, folder, uid, section, uid_validity)
        .await
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn imap_delete(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uid: u32,
    uid_validity: Option<u32>,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.imap_delete(handle, folder, uid, uid_validity).await
}

/// The same change to the flags of several messages in one folder.
// A command's arguments are the fields the webview sends.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn imap_store_many(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uids: Vec<u32>,
    add: Vec<String>,
    remove: Vec<String>,
    uid_validity: Option<u32>,
) -> Result<(), MailError> {
    main_only(&window)?;
    state
        .imap_store_many(handle, folder, uids, add, remove, uid_validity)
        .await
}

/// Move several messages out of one folder. Answers with one entry per
/// message that was there, and its new place when that could be found.
#[tauri::command]
pub async fn imap_move_many(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uids: Vec<u32>,
    destination: String,
    uid_validity: Option<u32>,
) -> Result<Vec<imap::Moved>, MailError> {
    main_only(&window)?;
    state
        .imap_move_many(handle, folder, uids, destination, uid_validity)
        .await
}

#[tauri::command]
pub async fn imap_delete_many(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    uids: Vec<u32>,
    uid_validity: Option<u32>,
) -> Result<(), MailError> {
    main_only(&window)?;
    state
        .imap_delete_many(handle, folder, uids, uid_validity)
        .await
}

/// Save a message into a folder. `message` is the whole message, base64.
/// Answers with where it was saved, when the server can be asked.
#[tauri::command]
pub async fn imap_append(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    folder: String,
    flags: Vec<String>,
    message: String,
    received: Option<i64>,
) -> Result<Option<imap::Located>, MailError> {
    main_only(&window)?;
    state
        .imap_append(handle, folder, flags, message, received)
        .await
}

#[tauri::command]
pub async fn imap_create_folder(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    path: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.imap_create_folder(handle, path).await
}

#[tauri::command]
pub async fn imap_rename_folder(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    from: String,
    to: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.imap_rename_folder(handle, from, to).await
}

#[tauri::command]
pub async fn imap_delete_folder(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    path: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.imap_delete_folder(handle, path).await
}

/// The filter scripts on the account's server and the Sieve extensions it
/// has. The filter service is signed in to with the account's own user name
/// and password, which stay here.
#[tauri::command]
pub async fn sieve_list(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
) -> Result<sieve::Listing, MailError> {
    main_only(&window)?;
    state.sieve_list(handle).await
}

#[tauri::command]
pub async fn sieve_read(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    name: String,
) -> Result<String, MailError> {
    main_only(&window)?;
    state.sieve_read(handle, name).await
}

/// Store a filter script and, with `activate`, make it the one that runs.
#[tauri::command]
pub async fn sieve_save(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    name: String,
    content: String,
    activate: bool,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.sieve_save(handle, name, content, activate).await
}

#[tauri::command]
pub async fn sieve_delete(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    name: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.sieve_delete(handle, name).await
}

/// Sign in to an outgoing server and out again, to check settings.
#[tauri::command]
pub async fn smtp_test(
    window: WebviewWindow,
    state: State<'_, MailState>,
    smtp: smtp::SmtpSettings,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.smtp_test(smtp).await
}

/// Remember an outgoing server and return the handle `smtp_send` takes. No
/// connection is made here; each send makes its own.
#[tauri::command]
pub async fn smtp_open(
    window: WebviewWindow,
    state: State<'_, MailState>,
    smtp: smtp::SmtpSettings,
) -> Result<String, MailError> {
    main_only(&window)?;
    state.smtp_open(smtp).await
}

/// Forget an outgoing server and its password.
#[tauri::command]
pub async fn smtp_close(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.smtp_close(handle).await
}

/// Send one message. `message` is the whole message, base64. `from` and
/// `recipients` are the envelope: bare addresses, Bcc included.
#[tauri::command]
pub async fn smtp_send(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    from: String,
    recipients: Vec<String>,
    message: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.smtp_send(handle, from, recipients, message).await
}

/// Suggest calendar and contacts server addresses for an address, from DNS
/// only. Answers with nothing when none are found; that is not an error.
#[tauri::command]
pub async fn dav_autoconfig(
    window: WebviewWindow,
    state: State<'_, MailState>,
    email: String,
) -> Result<Option<autoconfig::DavFound>, MailError> {
    main_only(&window)?;
    state.dav_autoconfig(email).await
}

/// Sign in to a calendar and contacts server and say what it has, to check
/// settings before they are saved.
#[tauri::command]
pub async fn dav_test(
    window: WebviewWindow,
    state: State<'_, MailState>,
    dav: dav::DavSettings,
) -> Result<dav::Found, MailError> {
    main_only(&window)?;
    state.dav_test(dav).await
}

/// Sign in, keep what discovery found, and return the handle the other
/// calendar and contacts commands take. A handle is for one kind: the
/// account's calendar server or its contacts server, which may be different
/// hosts with different passwords.
#[tauri::command]
pub async fn dav_open(
    window: WebviewWindow,
    state: State<'_, MailState>,
    dav: dav::DavSettings,
    kind: dav::Kind,
) -> Result<DavOpened, MailError> {
    main_only(&window)?;
    state.dav_open(dav, kind).await
}

/// Forget a calendar server and its password.
#[tauri::command]
pub async fn dav_close(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.dav_close(handle).await
}

#[tauri::command]
pub async fn dav_collections(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
) -> Result<Vec<dav::Collection>, MailError> {
    main_only(&window)?;
    state.dav_collections(handle, kind).await
}

#[tauri::command]
pub async fn dav_changes(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
    href: String,
    token: Option<String>,
) -> Result<dav::Changes, MailError> {
    main_only(&window)?;
    state.dav_changes(handle, kind, href, token).await
}

#[tauri::command]
pub async fn dav_get(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
    collection: String,
    hrefs: Vec<String>,
) -> Result<Vec<dav::Fetched>, MailError> {
    main_only(&window)?;
    state.dav_get(handle, kind, collection, hrefs).await
}

/// Create (no etag) or replace one event or contact. Returns its new etag
/// when the server gives one.
#[tauri::command]
pub async fn dav_put(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
    href: String,
    data: String,
    etag: Option<String>,
) -> Result<Option<String>, MailError> {
    main_only(&window)?;
    state.dav_put(handle, kind, href, data, etag).await
}

#[tauri::command]
pub async fn dav_delete(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
    href: String,
    etag: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.dav_delete(handle, kind, href, etag).await
}

#[tauri::command]
pub async fn dav_create_calendar(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    href: String,
    name: String,
    color: Option<String>,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.dav_create_calendar(handle, href, name, color).await
}

/// Create an address book inside the account's address book home.
#[tauri::command]
pub async fn dav_create_address_book(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    href: String,
    name: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.dav_create_address_book(handle, href, name).await
}

/// Delete a whole calendar or address book, with everything in it.
#[tauri::command]
pub async fn dav_delete_collection(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
    href: String,
) -> Result<(), MailError> {
    main_only(&window)?;
    state.dav_delete_collection(handle, kind, href).await
}

/// Rename ("name") or recolour ("color") a calendar or address book.
#[tauri::command]
pub async fn dav_set_property(
    window: WebviewWindow,
    state: State<'_, MailState>,
    handle: String,
    kind: dav::Kind,
    href: String,
    property: String,
    value: Option<String>,
) -> Result<(), MailError> {
    main_only(&window)?;
    state
        .dav_set_property(handle, kind, href, property, value)
        .await
}
