// `registerListener` and `remove_listener` are not commands we implement:
// they are the built-in mobile plugin commands that `addPluginListener()` and
// its `unregister()` on the JS side call to attach and detach an event
// channel. They still need generated permissions, so they are listed here.
const COMMANDS: &[&str] = &["is_metered", "registerListener", "remove_listener"];

fn main() {
    // Android-only plugin: no iOS sources, so we don't set ios_path.
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
