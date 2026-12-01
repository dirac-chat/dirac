const COMMANDS: &[&str] = &[
    "connect",
    "send",
    "stage",
    "begin_download",
    "download",
    "save",
    "cancel_save",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
