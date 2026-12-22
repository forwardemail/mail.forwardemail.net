# Vendored tauri 2.10.3

The crates.io 2.10.3 release with upstream fixes backported. Every file not
named below is byte-identical to the published crate (checksum
`da77cc00…ba2d`); `Cargo.lock`, `Cargo.toml.orig` and `.cargo_vcs_info.json`
are left out.

In `src/plugin/mobile.rs`, the plugin deadlock fixes:

- tauri-apps/tauri#15101 (in 2.11.0): the iOS plugin response handler no
  longer holds `PENDING_PLUGIN_CALLS` while it delivers the response.
- tauri-apps/tauri#15491 (in 2.11.3): the same for the Android handler and for
  both `CHANNELS` handlers.

In `src/webview/mod.rs`, the origin check on IPC requests (both in 2.11.1; the
code and its tests are those of 2.11.5):

- tauri-apps/tauri#15266: a command of the app itself, not only a plugin's, is
  refused to a page of another origin unless a `remote` capability allows it.
- tauri-apps/tauri@ba025588f (GHSA-7gmj-67g7-phm9): on Windows and Android a
  custom protocol is local only as `<protocol>.localhost`, not as any domain
  that starts with its name.

In `Cargo.toml` and `mobile/ios-api`, the Xcode 27 fixes (both in 2.12.3).
`mobile/ios-api` is byte-identical to the one in 2.12.7:

- swift-rs 1.0.9, as the crate and as the Swift package. Under Xcode 27 the
  1.0.7 crate builds the Swift code against the macOS SDK, and the Swift
  package before 1.0.9 has `@_cdecl` functions that are not `public`.
- tauri-apps/tauri#16246: the `@_cdecl` functions in `Tauri.swift` are
  `public`.

## Why

### Plugin deadlock

In 2.10.3 the handler runs inside `if let Some(handler) = LOCK.lock()...`, so
the lock stays held while the response goes back to the web view. A Swift
plugin answers on Tauri's "ipc" queue, and on iOS 26
`-[WKURLSchemeTask didReceiveResponse:]` called off the main thread waits for
the main run loop. If the page starts another plugin call at that moment, the
main thread blocks on the same lock in `run_command`. Neither thread moves: the
screen stops taking touches, and iOS kills the app with 0x8BADF00D at the next
scene change. Every 0.14.28 watchdog report has these two threads:

    main:  __psynch_mutexwait <- app <- WebURLSchemeHandlerCocoa::platformStartTask
    ipc:   callOnMainRunLoopAndWait <- -[WKURLSchemeTaskImpl didReceiveResponse:] <- app

### Origin check

Tauri injects its IPC script and key into every top-level page of a window.
2.10.3 checked a request against the capabilities only for plugin commands, or
when the app has a permission manifest of its own. This app has none, so a
window that had navigated to a remote page let that page call every command in
`generate_handler!`.

### Xcode 27

App Store Connect asks for the iOS 27 SDK (Xcode 27) from April 2027 and
warns about older builds before that (ITMS-90725). Xcode 27 builds Swift
packages with Swift Build, which in the release configuration makes a
`@_cdecl` function that is not `public` local to its object, so Rust cannot
link it. The entry points of the plugins in `src-tauri/plugins` are `public`
for the same reason.

`tauri-plugin-dialog`, `tauri-plugin-haptics` and `tauri-plugin-log` come from
crates.io, and their releases with `public` entry points need tauri 2.12.
swift-rs builds Swift in the debug configuration when the Cargo profile keeps
debug info, as `[profile.release]` in `src-tauri/Cargo.toml` does, and that
configuration keeps their entry points global. If that profile drops debug
info, the iOS build needs `rustup component add llvm-tools`: swift-rs uses
its `llvm-objcopy` to make them global again.

## Removing this

Delete this directory and the `[patch.crates-io]` entry in
`src-tauri/Cargo.toml` once the `tauri` crate moves to 2.12.3 or later, with
`@tauri-apps/api` and `@tauri-apps/cli` on the same minor. The CLI refuses a
crate and an npm package on different minor versions, so the crate cannot move
alone.

That move brings tao 0.37, which registers its own `TaoSceneDelegate` class.
`src-tauri/ios-inject/SceneDelegate.swift` declares a class with that name
(tao 0.34 has no scene delegate), so it has to be reworked in the same change.
