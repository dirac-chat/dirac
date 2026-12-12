// Rust handles the first three; the rest go to the Kotlin plugin, which
// Tauri reaches for any command Rust does not handle. `registerListener`
// attaches the page's listener for taps.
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
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
