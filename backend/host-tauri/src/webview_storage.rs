//! What the webview kept for the page before the page's storage moved into
//! the backend's data (`pageStorage.ts`, `dirac_core::page_storage`).
//!
//! WebView2, on Windows, keeps `localStorage` in LevelDB, whose files keep
//! a removed item's old value until it compacts them, which may be never
//! for a store this small: the drafts and texts the page kept there before
//! stay on disk in the clear. Once the page's storage has moved over and
//! been written, the folder WebView2 keeps it in goes, before a webview
//! opens it. WebView2 then makes a new, empty one, which the page fills
//! with what it keeps there: the theme of the first paint. The call's
//! settings (its chosen camera and microphone) go with the old folder, once.
//!
//! WebKit (macOS, Linux) keeps `localStorage` in SQLite, which reuses the
//! pages a removed item held: nothing of this is needed there.

#![cfg_attr(not(windows), allow(dead_code))]

use std::path::{Path, PathBuf};

/// Writes of the page's storage under way (`page_storage_write`). The app's
/// end waits for them, for a moment: a change the page made just before its
/// window closed reaches the disk.
pub(crate) static PAGE_WRITES: InFlight = InFlight::new();

/// Work under way, which may be waited for.
pub(crate) struct InFlight {
    count: std::sync::Mutex<usize>,
    done: std::sync::Condvar,
}

/// One piece of work under way, until dropped.
pub(crate) struct Working(&'static InFlight);

impl Drop for Working {
    fn drop(&mut self) {
        *self.0.count.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        self.0.done.notify_all();
    }
}

impl InFlight {
    pub(crate) const fn new() -> Self {
        Self {
            count: std::sync::Mutex::new(0),
            done: std::sync::Condvar::new(),
        }
    }

    pub(crate) fn start(&'static self) -> Working {
        *self.count.lock().unwrap_or_else(|e| e.into_inner()) += 1;
        Working(self)
    }

    /// Waits up to `patience` for the work under way to end: answers
    /// whether it did.
    pub(crate) fn wait(&self, patience: std::time::Duration) -> bool {
        let count = self.count.lock().unwrap_or_else(|e| e.into_inner());
        let (_count, waited) = self
            .done
            .wait_timeout_while(count, patience, |count| *count > 0)
            .unwrap_or_else(|e| e.into_inner());
        !waited.timed_out()
    }
}

/// Written in the page's storage folder once the page has written to it:
/// what the webview held has moved.
const MOVED: &str = "webview-moved";
/// Written once the webview's old storage is gone.
const CLEARED: &str = "webview-cleared";

/// Notes, after the page wrote to its storage in `root`, that what the
/// webview held has moved: the takeover is the page's first write.
pub(crate) fn note_moved(root: &Path) {
    let flag = root.join(dirac_core::page_storage::DIR).join(MOVED);
    if !flag.exists()
        && let Err(error) = std::fs::write(&flag, b"")
    {
        tracing::warn!(%error, "could not note that the page's storage moved");
    }
}

/// Where WebView2 keeps `localStorage`, under the app's webview data folder.
pub(crate) fn webview2_local_storage(webview_data: &Path) -> PathBuf {
    webview_data
        .join("EBWebView")
        .join("Default")
        .join("Local Storage")
}

/// Removes the webview's old `localStorage` folder `old`, once the page's
/// storage in `root` has moved, and before a webview has it open: it is
/// first renamed aside, which fails, changing nothing, while any file in
/// it is open. Answers whether it is gone.
pub(crate) fn clear_old(root: &Path, old: &Path) -> bool {
    let page = root.join(dirac_core::page_storage::DIR);
    if !page.join(MOVED).exists() || page.join(CLEARED).exists() {
        return false;
    }
    if old.exists() {
        let mut aside = old.as_os_str().to_owned();
        aside.push(" (removed)");
        let aside = PathBuf::from(aside);
        if let Err(error) = std::fs::rename(old, &aside) {
            tracing::warn!(%error, "the webview's old storage is in use: it goes at a later start");
            return false;
        }
        if let Err(error) = std::fs::remove_dir_all(&aside) {
            tracing::warn!(%error, "the webview's old storage could not be deleted");
            return false;
        }
    }
    if let Err(error) = std::fs::write(page.join(CLEARED), b"") {
        tracing::warn!(%error, "could not note that the webview's old storage is gone");
    }
    tracing::info!("the webview's old storage is gone");
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The app's end waits for a write under way, and for no longer than
    /// it may.
    #[test]
    fn the_end_waits_for_a_write_under_way() {
        static WRITES: InFlight = InFlight::new();
        let short = std::time::Duration::from_millis(50);
        assert!(WRITES.wait(short), "nothing under way");
        let writing = WRITES.start();
        let started = std::time::Instant::now();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            drop(writing);
        });
        assert!(WRITES.wait(std::time::Duration::from_secs(5)));
        assert!(started.elapsed() >= std::time::Duration::from_millis(250));
        let _stuck = WRITES.start();
        assert!(
            !WRITES.wait(short),
            "a write that never ends does not hold the end"
        );
    }

    #[test]
    fn the_webview_s_old_storage_goes_once_the_page_s_has_moved() {
        let dir = std::env::temp_dir().join(format!(
            "dirac-webview-storage-{}",
            dirac_core::util::random_id()
        ));
        let root = dir.join("backend");
        let old = webview2_local_storage(&dir.join("webview"));
        std::fs::create_dir_all(old.join("leveldb")).unwrap();
        std::fs::write(old.join("leveldb").join("000003.log"), b"a draft").unwrap();
        std::fs::create_dir_all(root.join(dirac_core::page_storage::DIR)).unwrap();
        assert!(
            !clear_old(&root, &old),
            "not before the page's storage moved"
        );
        assert!(old.exists());
        note_moved(&root);
        assert!(clear_old(&root, &old));
        assert!(!old.exists());
        assert!(!old.with_file_name("Local Storage (removed)").exists());
        // Once: the new storage the webview makes is its own.
        std::fs::create_dir_all(&old).unwrap();
        assert!(!clear_old(&root, &old));
        assert!(old.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
