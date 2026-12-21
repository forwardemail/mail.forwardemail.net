fn main() {
    // The version this program reports is the app's.
    println!("cargo::rerun-if-changed=../Cargo.toml");
    let app = std::fs::read_to_string("../Cargo.toml").expect("the app's Cargo.toml");
    let version = app
        .lines()
        .find_map(|line| line.strip_prefix("version = \""))
        .and_then(|rest| rest.strip_suffix('"'))
        .expect("the app's version");
    println!("cargo::rustc-env=FE_VERSION={version}");
    // The app's mail engine source asks which of the two it is built for:
    // the app (`desktop` or `mobile`, set by Tauri's build) or this program.
    println!("cargo::rustc-check-cfg=cfg(standalone_engine)");
    println!("cargo::rustc-check-cfg=cfg(desktop)");
    println!("cargo::rustc-check-cfg=cfg(mobile)");
    // (a feature of the app's test builds, which this program never has)
    println!("cargo::rustc-check-cfg=cfg(feature, values(\"webdriver\"))");
    println!("cargo::rustc-cfg=standalone_engine");
    // The OAuth client ids and the like are read from the environment when
    // the engine is compiled (../src/mail/oauth.rs).
    for name in [
        "FE_GOOGLE_OAUTH_CLIENT_ID",
        "FE_GOOGLE_OAUTH_CLIENT_SECRET",
        "FE_MICROSOFT_OAUTH_CLIENT_ID",
    ] {
        println!("cargo::rerun-if-env-changed={name}");
    }
}
