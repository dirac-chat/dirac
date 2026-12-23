//! Says on which day the backend was built: a device whose clock is before
//! that has a wrong clock (`account::settings`). Runs again whenever the
//! crate itself changed.

fn main() {
    let seconds = std::env::var("SOURCE_DATE_EPOCH")
        .ok()
        .and_then(|seconds| seconds.parse::<u64>().ok())
        .or_else(|| {
            let now = std::time::SystemTime::now();
            let since = now.duration_since(std::time::UNIX_EPOCH).ok()?;
            Some(since.as_secs())
        })
        .unwrap_or(0);
    println!(
        "cargo:rustc-env=DIRAC_CORE_BUILT_DAY={}",
        seconds / (24 * 60 * 60)
    );
}
