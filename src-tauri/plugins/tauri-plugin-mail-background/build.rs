// No commands of its own: the page asks through the mail engine's commands
// (src-tauri/src/mail/mod.rs), which check the request and call this crate.
const COMMANDS: &[&str] = &[];

fn main() {
    println!("cargo:rerun-if-changed=ios/Sources/MailBackgroundPlugin.swift");
    println!("cargo:rerun-if-changed=ios/Package.swift");

    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}
