const COMMANDS: &[&str] = &[
    "connect",
    "send",
    "stage",
    "reserve_file",
    "copy_access_token",
    "begin_download",
    "download",
    "save",
    "cancel_save",
    "stage_share",
];

fn main() {
    // The Android side opens what the Save dialog picked (`documents.rs`).
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
