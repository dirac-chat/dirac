// Rust handles the first three; the rest go to the Kotlin plugin, which
// Tauri reaches for any command Rust does not handle. `registerListener`
// attaches the page's listener for taps and `remove_listener` takes it away
// (Tauri's own mobile plugin commands, which still need permissions).
const COMMANDS: &[&str] = &[
    "set_settings",
    "set_focus",
    "test",
    "state",
    "downgraded_pushes",
    "take_tap",
    "open_settings",
    "request_permission",
    "registerListener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
