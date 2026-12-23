// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT
// Changed for Dirac, see VENDOR.md.

use std::{os::unix::ffi::OsStrExt, path::PathBuf, sync::Arc};

use tauri::{
    Resource, Runtime,
    plugin::{self, TauriPlugin},
};

use crate::{SingleInstanceCallback, manage_instance_lock, settle, socket, this_start};

/// Owns the Unix socket file, removed when the app exits (see [`crate::destroy`]).
struct InstanceLock(PathBuf);

impl Resource for InstanceLock {}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// The folder the system keeps for this user alone, whose short path leaves
/// room for a socket's name (104 bytes in all). Not the user's temporary
/// folder, which the system empties of what is old.
fn own_folder() -> std::io::Result<PathBuf> {
    let mut path = [0u8; libc::PATH_MAX as usize];
    // SAFETY: it writes at most the length it is given, with a NUL at the end.
    let length = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_CACHE_DIR,
            path.as_mut_ptr().cast(),
            path.len(),
        )
    };
    match path.get(..length.saturating_sub(1)) {
        Some(path) if !path.is_empty() => Ok(PathBuf::from(std::ffi::OsStr::from_bytes(path))),
        _ => Err(std::io::Error::last_os_error()),
    }
}

pub fn init<R: Runtime>(callback: Arc<SingleInstanceCallback<R>>) -> TauriPlugin<R> {
    plugin::Builder::new("single-instance")
        .setup(move |app, _api| {
            let identifier = app.config().identifier.replace(['.', '-'], "_");
            let path = own_folder()?.join(format!("{identifier}_si.sock"));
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

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    use super::*;

    #[test]
    fn the_socket_is_in_a_folder_of_this_user_alone() {
        let folder = own_folder().unwrap();
        let about = std::fs::metadata(&folder).unwrap();
        // SAFETY: it has no conditions and cannot fail.
        assert_eq!(about.uid(), unsafe { libc::getuid() });
        assert_eq!(about.permissions().mode() & 0o077, 0);
        let socket = folder.join("chat_dirac_dev_si.sock");
        assert!(socket.as_os_str().len() < 104, "{}", socket.display());
        let test = folder.join(format!("si-{}.sock", std::process::id()));
        std::os::unix::net::UnixListener::bind(&test).unwrap();
        std::fs::remove_file(test).unwrap();
    }
}
