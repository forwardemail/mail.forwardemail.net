// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use tauri::{command, plugin::PermissionState, AppHandle, Runtime, State};

use crate::{Notification, NotificationData, Result};

/// macOS answers through callbacks, and the permission prompt waits for the
/// person: those calls wait on a blocking thread, not on the async runtime.
#[cfg(target_os = "macos")]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| crate::Error::Io(std::io::Error::other(error)))?
}

#[command]
pub(crate) async fn is_permission_granted<R: Runtime>(
    _app: AppHandle<R>,
    notification: State<'_, Notification<R>>,
) -> Result<Option<bool>> {
    #[cfg(target_os = "macos")]
    let state = {
        use crate::NotificationExt;
        let _ = notification;
        blocking(move || _app.notification().permission_state()).await?
    };
    #[cfg(not(target_os = "macos"))]
    let state = notification.permission_state()?;
    match state {
        PermissionState::Granted => Ok(Some(true)),
        PermissionState::Denied => Ok(Some(false)),
        PermissionState::Prompt | PermissionState::PromptWithRationale => Ok(None),
    }
}

#[command]
pub(crate) async fn request_permission<R: Runtime>(
    _app: AppHandle<R>,
    notification: State<'_, Notification<R>>,
) -> Result<PermissionState> {
    #[cfg(target_os = "macos")]
    {
        use crate::NotificationExt;
        let _ = notification;
        blocking(move || _app.notification().request_permission()).await
    }
    #[cfg(not(target_os = "macos"))]
    notification.request_permission()
}

#[command]
pub(crate) async fn notify<R: Runtime>(
    _app: AppHandle<R>,
    notification: State<'_, Notification<R>>,
    options: NotificationData,
) -> Result<()> {
    let mut builder = notification.builder();
    builder.data = options;
    #[cfg(target_os = "macos")]
    {
        blocking(move || builder.show()).await
    }
    #[cfg(not(target_os = "macos"))]
    builder.show()
}
