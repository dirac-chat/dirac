const COMMANDS: &[&str] = &[
    "connect",
    "send",
    "stage",
    "reserve_file",
    "begin_download",
    "download",
    "save",
    "cancel_save",
    "shared_file",
    "stage_share",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
