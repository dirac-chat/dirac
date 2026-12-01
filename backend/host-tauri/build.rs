const COMMANDS: &[&str] = &[
    "connect",
    "send",
    "stage",
    "download",
    "save",
    "cancel_save",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
