# Vendored fork of tauri-plugin-notification 2.3.3

Identical to the crates.io 2.3.3 release except for the changes below in
ios/Sources, android/src/main/java, guest-js/init.ts, src/init-iife.js and this
README. (android/build,
Cargo.toml.orig and Cargo.lock from the published crate are left out.)

`toActiveNotification` force-unwrapped `notificationsMap[request.identifier]`.
That map lives in memory and only holds notifications this process scheduled.
Tapping a notification after iOS had killed the app, or presenting one the
plugin did not schedule, found no entry and crashed the app in Swift. Both
`willPresent` and `didReceive` (the tap) go through that function.

The fork reads the optional entry and fills `sound` and `attachments` from it
when present. It also returns the notification's `extra`, which the plugin
already stores in `userInfo["__EXTRA__"]` and which survives the app being
killed. Upstream's tap event carries no `extra` on iOS, so the app could not
tell which message a tap was for (src/utils/notification-bridge.js also keeps
an id map as a fallback).

The `init_plugin_notification` entry point in
ios/Sources/NotificationPlugin.swift is also `public`, as in upstream 2.6.0,
so Xcode 27 keeps it visible to the Rust linker in every Swift build
configuration (see vendor/tauri/README.forwardemail.md).

On Android:

- `writeActionGroup` stored each action under its type's id while
  `getActionGroup` reads it by index, so every action came back with an empty
  id and title. The empty id also gave the action the tap's request code, which
  cancelled the tap's `PendingIntent`: tapping the notification did nothing.
- `show` sets `sourceJson`, so a tap returns the notification with its `extra`.
- A tap that starts the app is kept until the page registers its
  `actionPerformed` listener.
- `requestPermissions` answers when the permission is already granted. It never
  settled on Android 13 and later.

In the page (guest-js/init.ts and its build, src/init-iife.js), a refused
`is_permission_granted` at startup is caught. On Android the script can run
while the web view's address is still about:blank; Tauri refuses the call, and
the unhandled rejection covered the app with the fatal error screen
(BrowserStack run 51364915809, Galaxy S23 and M32).

Delete this directory and restore the crates.io dependency once an upstream
release fixes these.
