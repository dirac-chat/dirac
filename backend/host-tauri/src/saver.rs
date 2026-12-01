//! The backend's own Save dialog, for what it writes for the user (a room key
//! export): the page names no place on disk and never holds the content.

use std::io::Write;

use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, FilePath};

/// Opens the system's Save dialog suggesting `name` and writes `data` where
/// the user picked: `Ok(false)` when they closed it. Blocks until then, so
/// it runs off the async runtime.
pub(crate) fn save<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    data: &[u8],
) -> Result<bool, String> {
    let Some(picked) = app.dialog().file().set_file_name(name).blocking_save_file() else {
        return Ok(false);
    };
    write_picked(app, picked, data).map_err(|error| format!("saving the file: {error}"))?;
    Ok(true)
}

/// Writes to the place the dialog returned: a path, or on Android a
/// `content://` address that only the system's document provider opens.
fn write_picked<R: Runtime>(
    app: &AppHandle<R>,
    picked: FilePath,
    data: &[u8],
) -> std::io::Result<()> {
    match picked {
        FilePath::Path(path) => std::fs::write(path, data),
        #[cfg(target_os = "android")]
        FilePath::Url(url) => {
            use tauri_plugin_fs::{FsExt, OpenOptions};
            let mut options = OpenOptions::new();
            options.read(false).write(true).truncate(true);
            let mut file = app
                .fs()
                .open(tauri_plugin_fs::FilePath::Url(url), options)?;
            file.write_all(data)?;
            file.flush()
        }
        #[cfg(not(target_os = "android"))]
        FilePath::Url(url) => {
            let _ = app;
            let path = url
                .to_file_path()
                .map_err(|_| std::io::Error::other(format!("cannot write to {url}")))?;
            let mut file = std::fs::File::create(path)?;
            file.write_all(data)?;
            file.flush()
        }
    }
}
