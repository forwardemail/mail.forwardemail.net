// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

//! Local notifications on macOS through UNUserNotificationCenter.
//!
//! notify-rust posts through NSUserNotificationCenter, which Apple deprecated
//! in macOS 11. It has no permission to ask for or read, current macOS can
//! drop what it is given without an error, and the system refuses it for an
//! app that also uses UNUserNotificationCenter (as this one does for remote
//! push). So a bundled app asks for the permission, reads it, and posts
//! through UNUserNotificationCenter, and a refusal reaches the caller.

use std::ptr::NonNull;
use std::sync::mpsc;
use std::time::Duration;

use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, ProtocolObject};
use objc2::{define_class, msg_send, AllocAnyThread};
use objc2_foundation::{NSError, NSObject, NSObjectProtocol, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationSettings,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use tauri::{plugin::PermissionState, AppHandle, Runtime};

/// How long the system may take to answer a query or accept a notification.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);

/// How long the person may take to answer the permission prompt.
const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

/// Whether this process runs from an app bundle. UNUserNotificationCenter
/// only exists for one: asking for it from a bare binary (`tauri dev`, a test
/// run of target/release) raises an Objective-C exception, which aborts.
/// Those keep the notify-rust path in desktop.rs.
pub(crate) fn is_bundled() -> bool {
    std::env::current_exe()
        .is_ok_and(|path| path.to_string_lossy().contains(".app/Contents/MacOS/"))
}

fn failed(message: impl Into<String>) -> crate::Error {
    crate::Error::Io(std::io::Error::other(message.into()))
}

fn authorization_status() -> crate::Result<UNAuthorizationStatus> {
    let (sender, receiver) = mpsc::channel();
    let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        let status = unsafe { settings.as_ref() }.authorizationStatus();
        let _ = sender.send(status);
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .getNotificationSettingsWithCompletionHandler(&block);
    receiver
        .recv_timeout(ANSWER_TIMEOUT)
        .map_err(|_| failed("Timed out reading the notification settings"))
}

fn state_of(status: UNAuthorizationStatus) -> PermissionState {
    if status == UNAuthorizationStatus::Authorized
        || status == UNAuthorizationStatus::Provisional
        || status == UNAuthorizationStatus::Ephemeral
    {
        PermissionState::Granted
    } else if status == UNAuthorizationStatus::Denied {
        PermissionState::Denied
    } else {
        PermissionState::Prompt
    }
}

/// The permission as System Settings has it now, without asking.
pub(crate) fn permission_state() -> crate::Result<PermissionState> {
    authorization_status().map(state_of)
}

/// Shows the system prompt the first time; afterwards answers what the person
/// chose (macOS asks once, then the choice lives in System Settings).
pub(crate) fn request_permission<R: Runtime>(app: &AppHandle<R>) -> crate::Result<PermissionState> {
    let state = permission_state()?;
    if state != PermissionState::Prompt {
        return Ok(state);
    }

    let (sender, receiver) = mpsc::channel::<(bool, Option<String>)>();
    // The prompt is asked for on the main thread, as AppKit apps do.
    app.run_on_main_thread(move || {
        let block = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            let message =
                unsafe { error.as_ref() }.map(|error| error.localizedDescription().to_string());
            let _ = sender.send((granted.as_bool(), message));
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert
                    | UNAuthorizationOptions::Badge
                    | UNAuthorizationOptions::Sound,
                &block,
            );
    })
    .map_err(|error| failed(format!("Could not reach the main thread: {error}")))?;

    match receiver.recv_timeout(PROMPT_TIMEOUT) {
        Ok((true, _)) => Ok(PermissionState::Granted),
        Ok((false, None)) => Ok(PermissionState::Denied),
        Ok((false, Some(message))) => {
            log::warn!("[notification] macOS refused the permission request: {message}");
            Err(failed(message))
        }
        // Still open: the person has not answered yet.
        Err(_) => Ok(PermissionState::Prompt),
    }
}

/// Hands a notification to the system and waits for it to be accepted.
/// A notification with the id of an earlier one replaces it.
pub(crate) fn show(id: i32, title: Option<String>, body: Option<String>) -> crate::Result<()> {
    if permission_state()? != PermissionState::Granted {
        return Err(failed(
            "Notifications are not allowed for this app in System Settings",
        ));
    }

    let content = UNMutableNotificationContent::new();
    if let Some(title) = title {
        content.setTitle(&NSString::from_str(&title));
    }
    if let Some(body) = body {
        content.setBody(&NSString::from_str(&body));
    }
    // No trigger: deliver now.
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
        &NSString::from_str(&id.to_string()),
        &content,
        None,
    );

    let (sender, receiver) = mpsc::channel::<Option<String>>();
    let block = RcBlock::new(move |error: *mut NSError| {
        let message =
            unsafe { error.as_ref() }.map(|error| error.localizedDescription().to_string());
        let _ = sender.send(message);
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .addNotificationRequest_withCompletionHandler(&request, Some(&block));

    match receiver.recv_timeout(ANSWER_TIMEOUT) {
        Ok(None) => Ok(()),
        Ok(Some(message)) => {
            log::warn!("[notification] macOS refused the notification: {message}");
            Err(failed(message))
        }
        Err(_) => Err(failed("macOS did not accept the notification in time")),
    }
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements and this type does not
    // implement Drop.
    #[unsafe(super(NSObject))]
    #[name = "FENotificationCenterDelegate"]
    struct CenterDelegate;

    unsafe impl NSObjectProtocol for CenterDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for CenterDelegate {
        // Without this macOS shows nothing while the app is in front, which
        // is where the person is when they press "Send a test notification".
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion_handler.call((UNNotificationPresentationOptions::Banner
                | UNNotificationPresentationOptions::List
                | UNNotificationPresentationOptions::Sound,));
        }
    }
);

/// Called from plugin setup. A delegate that is already there is kept: the
/// remote push plugin installs one that presents local notifications the
/// same way, and it is set up first.
pub(crate) fn init() {
    if !is_bundled() {
        return;
    }
    let center = UNUserNotificationCenter::currentNotificationCenter();
    if center.delegate().is_some() {
        return;
    }
    let delegate: Retained<CenterDelegate> = {
        let this = CenterDelegate::alloc().set_ivars(());
        unsafe { msg_send![super(this), init] }
    };
    // The delegate property is weak: keep ours alive for the process lifetime.
    let delegate: &'static CenterDelegate = unsafe { &*Retained::into_raw(delegate) };
    center.setDelegate(Some(ProtocolObject::from_ref(delegate)));
}
