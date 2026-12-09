# Vendored fork of tauri-plugin-opener 2.5.4

Byte-identical to the crates.io 2.5.4 release except for one fix in
ios/Sources/OpenerPlugin.swift: UIApplication.open is dispatched to the main
thread. Upstream calls it on the plugin invoke (IPC) queue, which Main Thread
Checker flags on device and which is undefined behavior for UIKit.

Two more changes are for Xcode 27 (see vendor/tauri/README.forwardemail.md):
the `init_plugin_opener` entry point in the same file is `public`, as in
upstream 2.7.1, and ios/Package.resolved pins swift-rs 1.0.9.

Captured on a physical iPhone 2026-08-26 (Forward Email debug build):

    Main Thread Checker: UI API called on a background thread:
    -[UIApplication openURL:options:completionHandler:]
    ... OpenerPlugin.open ... Queue name: ipc

Delete this directory and restore the crates.io dependency once an upstream
release contains the fix (submitted from this repo; see the PR referenced in
the commit that added this fork).
