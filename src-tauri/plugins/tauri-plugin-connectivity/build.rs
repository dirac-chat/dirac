// `registerListener` is not a command we implement — it is the built-in mobile
// plugin command that `addPluginListener()` on the JS side calls to attach an
// event channel. It still needs a generated permission, so it is listed here.
const COMMANDS: &[&str] = &["is_metered", "registerListener"];

fn main() {
    // Android-only plugin: no iOS sources, so we don't set ios_path.
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
