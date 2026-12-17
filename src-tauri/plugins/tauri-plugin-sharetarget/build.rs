const COMMANDS: &[&str] = &[
    "ping",
    "registerListener",
    "remove_listener",
    "pop_share_queue",
    "copy_share",
];

fn main() {
    // Android-only vendored build: no iOS sources, so we don't set ios_path.
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
