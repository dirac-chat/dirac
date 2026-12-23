const COMMANDS: &[&str] = &[
    "connect",
    "send",
    "stage",
    "discard",
    "reserve_file",
    "show_developer_tools",
    "copy_access_token",
    "copy_secret",
    "begin_download",
    "download",
    "save",
    "cancel_save",
    "stage_share",
    "amend_share",
    "store_encryption",
    "set_aside_unreadable_data",
    "page_storage_load",
    "page_storage_write",
    "page_journal_load",
    "page_journal_put_part",
    "page_journal_part",
    "page_journal_apply",
    "page_journal_moved",
    "probe",
    "restart",
    "take_carry",
];

fn main() {
    // The Android side opens what the Save dialog picked (`documents.rs`).
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
        // As in the app's own build script: the tests' SQLite is theirs
        // alone, or the system's NSS that `trust.rs` loads crashes on it.
        println!("cargo:rustc-link-arg=-Wl,--exclude-libs,ALL");
    }
}
