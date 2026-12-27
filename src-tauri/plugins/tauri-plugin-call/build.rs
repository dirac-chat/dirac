// The Kotlin plugin answers all of them: Tauri reaches it for any command
// Rust does not handle. `registerListener` and `remove_listener` attach and
// detach the page's listeners (Tauri's own, which still need permissions).
// `page_started`, which only Rust calls, is no command of the page's.
// On iOS Rust answers them (`src/ios.rs`), with three of its own.
const COMMANDS: &[&str] = &[
    "set_call",
    "end_call",
    "outputs",
    "choose_output",
    "registerListener",
    "remove_listener",
    "register_listener",
    "pick_output",
    "resume_call",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
