// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT
// Changed for Dirac, see VENDOR.md.

use std::{path::PathBuf, sync::Arc};

use tauri::{
    Resource, Runtime,
    plugin::{self, TauriPlugin},
};

use crate::{Look, SingleInstanceCallback, manage_instance_lock, settle, socket, this_start};

/// Owns the Unix socket file, removed when the app exits (see [`crate::destroy`]).
struct InstanceLock(PathBuf);

impl Resource for InstanceLock {}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub fn init<R: Runtime>(callback: Arc<SingleInstanceCallback<R>>) -> TauriPlugin<R> {
    plugin::Builder::new("single-instance")
        .setup(move |app, _api| {
            // In /tmp, as a socket's path must be shorter than 100 characters.
            let identifier = app.config().identifier.replace(['.', '-'], "_");
            let path = PathBuf::from(format!("/tmp/{identifier}_si.sock"));
            let (cwd, args) = this_start();
            settle(app, || socket::hand_over(&path, &cwd, &args));
            // This copy has the place: what an earlier one left goes.
            let _ = std::fs::remove_file(&path);
            manage_instance_lock(app, InstanceLock(path.clone()));
            let app = app.clone();
            let callback = callback.clone();
            tauri::async_runtime::spawn(async move {
                match tokio::net::UnixListener::bind(path) {
                    Ok(listener) => {
                        let take = move |args, cwd| callback(&app, args, cwd);
                        socket::answer(listener, take).await;
                    }
                    Err(error) => tracing::error!(
                        "single_instance failed to listen to other processes - launching normally: {error}"
                    ),
                }
            });
            Ok(())
        })
        .build()
}
