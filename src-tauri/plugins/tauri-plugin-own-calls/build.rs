// The Kotlin plugin answers all of them, as in tauri-plugin-call. No key, token
// or address of a call goes through the page.
// On iOS Rust answers them (`src/ios.rs`), under the first name Tauri tries.
const COMMANDS: &[&str] = &[
    "start",
    "ask",
    "registerListener",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
