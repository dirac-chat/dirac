//! Dirac installed from the Microsoft Store: the same program as the
//! installer's, which Windows runs as part of a package (`scripts/msix.mjs`
//! makes it). What differs is decided here, as the app runs:
//!
//! - the package has an app ID of its own, and Windows takes notifications
//!   under no other ([`app_id`]);
//! - Windows shows a packaged app the user's AppData with the package's own
//!   files laid over it. Under the same name, the app would open the data of
//!   a Dirac installed beside it, change those files in place, put new ones
//!   in the package and lose them with it. So it has a name of its own
//!   ([`own_identifier`]), and the two are two installations with two
//!   sign-ins;
//! - other programs, Windows' notifications among them, do not see what the
//!   app writes to AppData: what they read goes to [`shared_folder`];
//! - Windows keeps the package's programs where the app cannot open the
//!   thumbnail worker to its container, so that runs from a copy
//!   ([`worker_folder`]), started by a small program outside the package,
//!   whose data it could open otherwise;
//! - the Store updates it, and the app's updater stays out of it;
//! - it has no uninstaller that could take anything back outside the
//!   package, so the browser tabs never ask Windows to trust a certificate.

use std::{path::PathBuf, sync::OnceLock};

use windows::{
    core::PWSTR,
    Storage::{ApplicationData, StorageFolder},
    Win32::{
        Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS},
        Storage::Packaging::Appx::GetCurrentApplicationUserModelId,
    },
};

/// The app ID of the package this process runs from, if it runs from one.
pub fn app_id() -> Option<&'static str> {
    static ID: OnceLock<Option<String>> = OnceLock::new();
    ID.get_or_init(|| {
        let mut length = 0;
        // SAFETY: asks for the length alone.
        let asked = unsafe { GetCurrentApplicationUserModelId(&mut length, None) };
        if asked != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }
        let mut id = vec![0u16; length as usize];
        // SAFETY: a live buffer of the length given.
        let read =
            unsafe { GetCurrentApplicationUserModelId(&mut length, Some(PWSTR(id.as_mut_ptr()))) };
        (read == ERROR_SUCCESS).then(|| {
            String::from_utf16_lossy(&id)
                .trim_end_matches('\0')
                .to_owned()
        })
    })
    .as_deref()
}

/// What the app goes by when it runs from the package: the name of its
/// folders, of its entry in Credential Manager and of its single instance.
pub fn own_identifier(identifier: &str) -> String {
    format!("{identifier}.store")
}

/// A folder of the package for files other programs read, which Windows
/// empties when it needs the space.
pub fn shared_folder() -> Option<PathBuf> {
    folder("notifications", |data| data.TemporaryFolder())
}

/// The folder the thumbnail worker is copied to and runs from.
pub fn worker_folder() -> Option<PathBuf> {
    folder("thumbnails", |data| data.LocalCacheFolder()).map(|cache| cache.join("worker"))
}

/// A folder Windows keeps for the package, by the path every program sees.
fn folder(
    purpose: &str,
    of: impl Fn(&ApplicationData) -> windows::core::Result<StorageFolder>,
) -> Option<PathBuf> {
    app_id()?;
    match ApplicationData::Current()
        .and_then(|data| of(&data))
        .and_then(|folder| folder.Path())
    {
        Ok(path) => Some(PathBuf::from(path.to_os_string())),
        Err(error) => {
            eprintln!("the package has no folder for {purpose}: {error}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outside_a_package_the_app_is_the_installed_one() {
        assert_eq!(app_id(), None);
        assert_eq!(shared_folder(), None);
        assert_eq!(worker_folder(), None);
    }

    #[test]
    fn the_store_app_and_the_installed_one_share_no_name() {
        assert_eq!(own_identifier("chat.dirac"), "chat.dirac.store");
    }
}
