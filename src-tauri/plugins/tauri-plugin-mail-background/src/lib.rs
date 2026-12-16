//! New mail on other providers while the app is in the background.
//!
//! The mail engine (src-tauri/src/mail/background.rs) does the looking. This
//! crate is the platform's side of it: the Android service and periodic job,
//! the iOS background refresh, where the accounts are kept between runs (the
//! Android Keystore, the iOS Keychain), and the notifications.
//!
//! The page does not call this plugin. It asks the engine's commands
//! (`mail_background_set`, `mail_background_status`), which check what it
//! sent and then call `MailBackground` here.

use serde_json::Value;
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "ios")]
use std::ffi::{c_char, CString};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mail_background);

/// The engine's own entry points, for the iOS side to call when the system
/// runs a background refresh. Android calls the engine through JNI by name.
#[cfg(target_os = "ios")]
#[derive(Clone, Copy)]
pub struct Engine {
    pub check:
        unsafe extern "C" fn(*const c_char, *const c_char, *const c_char, u32, u64) -> *mut c_char,
    pub free: unsafe extern "C" fn(*mut c_char),
    pub stop: extern "C" fn(u64),
    pub plan: unsafe extern "C" fn(*const c_char, i32, i32, i32, i32) -> *mut c_char,
}

// MailBackgroundPlugin.swift. Called directly, as tauri-plugin-mobile-push
// does: run_mobile_plugin has hung on iOS.
#[cfg(target_os = "ios")]
extern "C" {
    fn mail_background_set_engine(
        check: unsafe extern "C" fn(
            *const c_char,
            *const c_char,
            *const c_char,
            u32,
            u64,
        ) -> *mut c_char,
        free: unsafe extern "C" fn(*mut c_char),
        stop: extern "C" fn(u64),
        plan: unsafe extern "C" fn(*const c_char, i32, i32, i32, i32) -> *mut c_char,
    );
    fn mail_background_configure(
        mode: *const c_char,
        config: *const c_char,
        dir: *const c_char,
    ) -> i32;
    fn mail_background_status(buffer: *mut c_char, capacity: usize) -> i32;
}

pub struct MailBackground<R: Runtime>(#[allow(dead_code)] PluginHandle<R>);

#[cfg(target_os = "android")]
#[derive(serde::Serialize)]
struct Configure<'a> {
    mode: &'a str,
    config: &'a str,
    dir: &'a str,
}

impl<R: Runtime> MailBackground<R> {
    /// Store the accounts and start, change or stop looking. `mode` is
    /// "off", "periodic" or (Android) "watch"; `config` is the JSON the
    /// engine reads; `dir` is where the app keeps its settings files.
    pub async fn configure(&self, mode: &str, config: &str, dir: &str) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.0
                .run_mobile_plugin_async::<Value>("configure", Configure { mode, config, dir })
                .await
                .map(|_| ())
                .map_err(|err| err.to_string())
        }
        #[cfg(target_os = "ios")]
        {
            let text = |value: &str| CString::new(value).map_err(|_| "Not valid".to_string());
            let (mode, config, dir) = (text(mode)?, text(config)?, text(dir)?);
            // SAFETY: three NUL-terminated strings that outlive the call.
            match unsafe { mail_background_configure(mode.as_ptr(), config.as_ptr(), dir.as_ptr()) }
            {
                0 => Ok(()),
                1 => Err("unsupported".into()),
                _ => Err("The accounts could not be stored on this device".into()),
            }
        }
    }

    /// Open the system's list of apps and their battery limits.
    #[cfg(target_os = "android")]
    pub async fn open_battery_settings(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async::<Value>("openBatterySettings", ())
            .await
            .map(|_| ())
            .map_err(|err| err.to_string())
    }

    /// The mode in use, the modes this device has, and what the system
    /// allows, as the platform reports them.
    pub async fn status(&self) -> Result<Value, String> {
        #[cfg(target_os = "android")]
        {
            self.0
                .run_mobile_plugin_async::<Value>("status", ())
                .await
                .map_err(|err| err.to_string())
        }
        #[cfg(target_os = "ios")]
        {
            let mut buffer = vec![0u8; 2048];
            // SAFETY: the buffer is writable for its whole length.
            let written =
                unsafe { mail_background_status(buffer.as_mut_ptr().cast(), buffer.len()) };
            let length = usize::try_from(written).map_err(|_| "unavailable".to_string())?;
            serde_json::from_slice(&buffer[..length.min(buffer.len())])
                .map_err(|_| "unavailable".to_string())
        }
    }
}

/// Access to the background side from the app's commands.
pub trait MailBackgroundExt<R: Runtime> {
    fn mail_background(&self) -> &MailBackground<R>;
}

impl<R: Runtime, T: Manager<R>> MailBackgroundExt<R> for T {
    fn mail_background(&self) -> &MailBackground<R> {
        self.state::<MailBackground<R>>().inner()
    }
}

fn plugin<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("mail-background")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let handle = api.register_android_plugin(
                "net.forwardemail.mailbackground",
                "MailBackgroundPlugin",
            )?;
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_mail_background)?;
            app.manage(MailBackground(handle));
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    plugin()
}

#[cfg(target_os = "ios")]
pub fn init<R: Runtime>(engine: Engine) -> TauriPlugin<R> {
    // SAFETY: plain function pointers, kept by the Swift side for the life
    // of the app.
    unsafe { mail_background_set_engine(engine.check, engine.free, engine.stop, engine.plan) };
    plugin()
}
