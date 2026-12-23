//! The app's log on iOS, which shows a program's standard error only to a
//! debugger: also a file among the app's caches, which a developer's Mac can
//! copy from the device. The file starts over once it is large; the one
//! before stays beside it.

use std::{
    fs::File,
    io::Write,
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

/// How large the file may be when the app starts.
const LARGE: u64 = 4 << 20;

static FILE: OnceLock<Option<Mutex<File>>> = OnceLock::new();

/// Writes to standard error and to the file.
pub struct Log;

impl Write for Log {
    fn write(&mut self, text: &[u8]) -> std::io::Result<usize> {
        let _ = std::io::stderr().write_all(text);
        if let Some(file) = FILE.get_or_init(|| open().ok().map(Mutex::new)) {
            let _ = file
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .write_all(text);
        }
        Ok(text.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn open() -> std::io::Result<File> {
    // The app's own folder on iOS.
    let home = std::env::var_os("HOME").ok_or(std::io::ErrorKind::NotFound)?;
    let folder = PathBuf::from(home).join("Library/Caches");
    std::fs::create_dir_all(&folder)?;
    let path = folder.join("dirac.log");
    if std::fs::metadata(&path).is_ok_and(|file| file.len() > LARGE) {
        std::fs::rename(&path, folder.join("dirac.old.log"))?;
    }
    File::options().create(true).append(true).open(path)
}
