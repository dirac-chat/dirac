fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        // NDK r27 needs explicit linker flags for 16 KB page devices.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    tauri_build::build();

    // Ensure Cargo recompiles when frontend dist changes.
    // tauri_build::build() watches the dist directory, but only detects
    // directory-level mtime changes. If Vite rebuilds in-place without
    // changing the directory mtime, Cargo may skip recompilation and
    // serve stale assets via the localhost plugin.
    // Watching index.html guarantees a rebuild whenever the frontend is rebuilt
    // (Vite always regenerates index.html with new asset hashes).
    println!("cargo:rerun-if-changed=../web/dist/index.html");

    // These images are embedded in the executable by include_image!. Cargo does
    // not otherwise notice PNG-only edits, which can leave stale tray artwork in
    // a newly packaged app.
    for icon in [
        "tray-macos",
        "tray-macos-unread",
        "tray-macos-ping",
        "tray-light",
        "tray-dark",
        "tray-unread-light",
        "tray-unread-dark",
        "tray-ping-light",
        "tray-ping-dark",
        "tray-unread",
        "tray-ping",
        "overlay-unread",
        "overlay-ping",
    ] {
        println!("cargo:rerun-if-changed=icons/{icon}.png");
    }
}
