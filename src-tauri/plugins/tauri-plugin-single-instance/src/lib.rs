// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT
// Changed for Dirac, see VENDOR.md.

//! Keeps a single copy of the app running. A second start hands itself to the
//! running copy, which shows its window, and ends; beside a copy that is
//! ending it waits and becomes the app itself.

#![cfg(not(any(target_os = "android", target_os = "ios")))]

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, Resource, ResourceId, Runtime, plugin::TauriPlugin};

#[cfg(target_os = "windows")]
#[path = "platform_impl/windows.rs"]
mod platform_impl;
#[cfg(target_os = "linux")]
#[path = "platform_impl/linux.rs"]
mod platform_impl;
#[cfg(target_os = "macos")]
#[path = "platform_impl/macos.rs"]
mod platform_impl;
#[cfg(any(target_os = "macos", all(test, unix)))]
mod socket;

/// How long a second start waits for the running copy to answer once.
const ANSWER_PATIENCE: Duration = Duration::from_secs(10);

/// How long a second start keeps looking beside a copy that neither takes it
/// nor goes. A copy that is ending gives its place up long before.
const PATIENCE: Duration = Duration::from_secs(30);

/// How often it looks.
const STEP: Duration = Duration::from_millis(50);

/// Called in the running copy for each second start, with that start's
/// arguments and working directory. Says whether this copy took the start:
/// `false` when it is ending, so that the start becomes the app.
pub(crate) type SingleInstanceCallback<R> =
    dyn Fn(&AppHandle<R>, Vec<String>, String) -> bool + Send + Sync + 'static;

/// What came of one look for a running copy.
pub(crate) enum Look {
    /// No other copy runs: this one has the place.
    Alone,
    /// The running copy took this start.
    Taken,
    /// A copy that is ending, gone, or does not answer, has the place.
    Again(String),
}

/// Looks until this copy has the place, or until another took this start:
/// then this process ends. Beside a copy that keeps the place without
/// answering, it ends too, as a failure.
pub(crate) fn settle<R: Runtime>(app: &AppHandle<R>, mut look: impl FnMut() -> Look) {
    let since = Instant::now();
    loop {
        let code = match look() {
            Look::Alone => return,
            Look::Taken => 0,
            Look::Again(why) if since.elapsed() < PATIENCE => {
                tracing::debug!(%why, "single instance: the running copy did not take this start");
                std::thread::sleep(STEP);
                continue;
            }
            Look::Again(why) => {
                eprintln!("another copy of the app runs and does not answer: {why}");
                1
            }
        };
        app.cleanup_before_exit();
        std::process::exit(code);
    }
}

/// The plugin, with what the running copy does for each second start (see
/// [`SingleInstanceCallback`]). Register it first: plugins are set up in the
/// order they were added, and a second start should do nothing before this.
pub fn init<
    R: Runtime,
    F: Fn(&AppHandle<R>, Vec<String>, String) -> bool + Send + Sync + 'static,
>(
    f: F,
) -> TauriPlugin<R> {
    platform_impl::init(Arc::new(f))
}

/// Gives the place up (the named mutex on Windows, the D-Bus name on Linux, the
/// Unix socket on macOS): the next start becomes the app. Tauri does it in
/// [`AppHandle::cleanup_before_exit`]; call it to do so earlier.
pub fn destroy<R: Runtime, M: Manager<R>>(manager: &M) {
    if let Some(lock) = manager.try_state::<InstanceLockId>() {
        let _ = manager.resources_table().close(lock.0);
    }
}

struct InstanceLockId(ResourceId);

/// Stores the platform lock in the app's resource table, which Tauri clears in
/// [`AppHandle::cleanup_before_exit`], so the lock's [`Drop`] implementation
/// releases it only once the app is really exiting.
pub(crate) fn manage_instance_lock<R: Runtime, M: Manager<R>>(manager: &M, lock: impl Resource) {
    let rid = manager.resources_table().add(lock);
    manager.manage(InstanceLockId(rid));
}

/// This start's working directory and arguments, as the running copy gets them.
pub(crate) fn this_start() -> (String, Vec<String>) {
    let cwd = std::env::current_dir()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let args = std::env::args_os()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    (cwd, args)
}
