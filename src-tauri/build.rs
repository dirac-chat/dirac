fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target == "android" {
        // NDK r27 needs explicit linker flags for 16 KB page devices.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    if target == "linux" {
        // The SQLite in the app (SQLCipher) is the app's alone. The linker
        // would export the part of it that WebKitGTK calls by name, and every
        // library the app loads would take that part from the app and the rest
        // from the system's SQLite: NSS, which keeps the certificates
        // (host-tauri/src/trust.rs), hangs on the mix.
        println!("cargo:rustc-link-arg-bins=-Wl,--exclude-libs,ALL");
    }
    refuse_mixed_calls(&target);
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

/// A build has Element Call's calls or Dirac's own, as DIRAC_CALLS says
/// (scripts/calls-build.mjs): the page follows the variable, the native part
/// the feature `own-calls`, and one without the other makes an app with both
/// or with none.
fn refuse_mixed_calls(target: &str) {
    println!("cargo:rerun-if-env-changed=DIRAC_CALLS");
    let asked = std::env::var("DIRAC_CALLS").is_ok_and(|calls| calls == "own");
    let native = std::env::var_os("CARGO_FEATURE_OWN_CALLS").is_some();
    assert!(
        asked == native,
        "DIRAC_CALLS=own and the feature `own-calls` go together"
    );
    assert!(
        !native || target == "android" || target == "ios",
        "Dirac's own calls are for Android and iOS only"
    );
}
