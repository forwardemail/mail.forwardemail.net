fn main() {
    // Embed build date as a compile-time constant for the About dialog
    let now = time::OffsetDateTime::now_utc();
    println!(
        "cargo:rustc-env=BUILD_DATE={:04}-{:02}-{:02}",
        now.year(),
        now.month() as u8,
        now.day()
    );
    // Set only where the mail engine is built as the terminal client's own
    // program (engine/build.rs), without the app around it.
    println!("cargo::rustc-check-cfg=cfg(standalone_engine)");
    // Devices with 16 KB memory pages load only a library aligned to them, and
    // Google Play asks for it. The NDK does so by itself only from r28 on.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo::rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
    }
    tauri_build::build()
}
