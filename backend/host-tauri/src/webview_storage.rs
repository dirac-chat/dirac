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
//! WebView2 keeps the page's databases (IndexedDB) in LevelDB too: their
//! folder goes in the same way, once what the page was sending has moved
//! (`journalStore.ts`). What is left in it then is nothing the page reads
//! again.
//!
//! WebKit (macOS, Linux) keeps `localStorage` in SQLite, which reuses the
//! pages a removed item held, and deletes a database with its file: nothing
//! of this is needed there.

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

/// Something the webview kept for the page in a folder of its own.
pub(crate) struct Kept {
    /// Written in the page's storage folder once what the webview held has
    /// moved.
    moved: &'static str,
    /// Written there once the webview's old folder is gone.
    cleared: &'static str,
    /// WebView2's folder for it.
    folder: &'static str,
}

/// `localStorage`. It has moved once the page has written to its storage:
/// the takeover is the page's first write.
pub(crate) const LOCAL_STORAGE: Kept = Kept {
    moved: "webview-moved",
    cleared: "webview-cleared",
    folder: "Local Storage",
};

/// The page's databases. They have moved when the page says so
/// (`page_journal_moved`).
pub(crate) const DATABASES: Kept = Kept {
    moved: "webview-databases-moved",
    cleared: "webview-databases-cleared",
    folder: "IndexedDB",
};

/// Notes, in the page's storage in `root`, that what the webview held of
/// `kept` has moved.
pub(crate) fn note_moved(root: &Path, kept: &Kept) {
    let flag = root.join(dirac_core::page_storage::DIR).join(kept.moved);
    if !flag.exists()
        && let Err(error) = std::fs::write(&flag, b"")
    {
        tracing::warn!(%error, "could not note that the page's storage moved");
    }
}

/// Where WebView2 keeps `kept`, under the app's webview data folder.
pub(crate) fn webview2_folder(webview_data: &Path, kept: &Kept) -> PathBuf {
    webview_data
        .join("EBWebView")
        .join("Default")
        .join(kept.folder)
}

/// Removes the folder under `webview_data` in which the webview had `kept`,
/// once that has moved to the page's storage in `root`, and before a webview
/// has it open: it is first renamed aside, which fails, changing nothing,
/// while any file in it is open. Answers whether it is gone.
pub(crate) fn clear_old(root: &Path, webview_data: &Path, kept: &Kept) -> bool {
    let page = root.join(dirac_core::page_storage::DIR);
    if !page.join(kept.moved).exists() || page.join(kept.cleared).exists() {
        return false;
    }
    let old = webview2_folder(webview_data, kept);
    if old.exists() {
        let mut aside = old.as_os_str().to_owned();
        aside.push(" (removed)");
        let aside = PathBuf::from(aside);
        if let Err(error) = std::fs::rename(&old, &aside) {
            tracing::warn!(%error, "the webview's old storage is in use: it goes at a later start");
            return false;
        }
        if let Err(error) = std::fs::remove_dir_all(&aside) {
            tracing::warn!(%error, "the webview's old storage could not be deleted");
            return false;
        }
    }
    if let Err(error) = std::fs::write(page.join(kept.cleared), b"") {
        tracing::warn!(%error, "could not note that the webview's old storage is gone");
    }
    tracing::info!(kept = kept.folder, "the webview's old storage is gone");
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
        for (kept, other) in [(LOCAL_STORAGE, DATABASES), (DATABASES, LOCAL_STORAGE)] {
            goes_once_moved(&kept, &other);
        }
    }

    fn goes_once_moved(kept: &Kept, other: &Kept) {
        let dir = std::env::temp_dir().join(format!(
            "dirac-webview-storage-{}",
            dirac_core::util::random_id()
        ));
        let root = dir.join("backend");
        let webview = dir.join("webview");
        let old = webview2_folder(&webview, kept);
        std::fs::create_dir_all(old.join("leveldb")).unwrap();
        std::fs::write(old.join("leveldb").join("000003.log"), b"a draft").unwrap();
        std::fs::create_dir_all(root.join(dirac_core::page_storage::DIR)).unwrap();
        assert!(
            !clear_old(&root, &webview, kept),
            "not before the page's storage moved"
        );
        assert!(old.exists());
        note_moved(&root, other);
        assert!(!clear_old(&root, &webview, kept), "another thing moved");
        assert!(old.exists());
        note_moved(&root, kept);
        assert!(clear_old(&root, &webview, kept));
        assert!(!old.exists());
        assert!(
            !old.with_file_name(format!("{} (removed)", kept.folder))
                .exists()
        );
        // Once: the new storage the webview makes is its own.
        std::fs::create_dir_all(&old).unwrap();
        assert!(!clear_old(&root, &webview, kept));
        assert!(old.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
