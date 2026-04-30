fn main() {
    tauri_build::build();

    // Ensure Cargo recompiles when frontend dist changes.
    // tauri_build::build() watches the dist directory, but only detects
    // directory-level mtime changes. If Vite rebuilds in-place without
    // changing the directory mtime, Cargo may skip recompilation and
    // serve stale assets via the localhost plugin.
    // Watching index.html guarantees a rebuild whenever the frontend is rebuilt
    // (Vite always regenerates index.html with new asset hashes).
    println!("cargo:rerun-if-changed=../web/dist/index.html");
}
