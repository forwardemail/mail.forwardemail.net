const COMMANDS: &[&str] = &[
    "get_state",
    "register",
    "pick_distributor",
    "drain_messages",
    "take_pending_taps",
    "unregister",
    "set_preview",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
