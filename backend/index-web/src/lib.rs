//! The message search index of one account in the browser.
//!
//! The browser keeps the index in the origin's private file system, which
//! SQLite can only use synchronously, through handles that only a dedicated
//! worker may open. The backend runs in shared workers, which cannot open
//! them, so the index is a module of its own: one tab starts a dedicated
//! worker for each account (`web/src/backend/indexWorker.ts`), which loads
//! this module and answers the account's backend through a message port.
//!
//! The database is the same as on native hosts (`dirac-index`). It lives in
//! a pool of file handles of its own per login, in a directory named after
//! the login's stores (`dirac_index::web_directory`), which goes as a whole
//! when the login goes.

#![cfg(target_family = "wasm")]

use std::cell::RefCell;

use dirac_index::{
    Index, Journal,
    model::{Op, Reply},
};
use rusqlite::{Connection, OpenFlags};
use sqlite_wasm_rs::{WasmOsCallback, vfs::VfsFilesManager as _};
use sqlite_wasm_vfs::sahpool::{OpfsSAHError, OpfsSAHPoolCfgBuilder, OpfsSAHPoolUtil, install};
use wasm_bindgen::prelude::*;

/// The database's name in its pool.
const FILE: &str = "/search.sqlite3";

/// The name of the pool of the index in `directory`: one per directory.
fn vfs_name(directory: &str) -> String {
    let name: String = directory
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    format!("dirac-search{name}")
}

/// An error for the worker script: `noStorage: ...` where this browser
/// cannot keep the index at all, anything else where opening or a request
/// failed.
fn failure(error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&error.to_string())
}

/// The index of one account, open.
#[wasm_bindgen]
pub struct IndexDb {
    index: RefCell<Option<Index>>,
    pool: OpfsSAHPoolUtil,
}

/// The pool is prepared asynchronously without a key or a SQLite handle.
#[wasm_bindgen]
pub struct IndexPool {
    name: String,
    pool: Option<OpfsSAHPoolUtil>,
}

#[wasm_bindgen]
impl IndexPool {
    /// Prepares the file handles while the worker holds the directory lock.
    pub async fn prepare(directory: String) -> Result<IndexPool, JsValue> {
        console_error_panic_hook::set_once();
        let name = vfs_name(&directory);
        let config = OpfsSAHPoolCfgBuilder::new()
            .vfs_name(&name)
            .directory(&directory)
            .build();
        let pool =
            install::<WasmOsCallback>(&config, false)
                .await
                .map_err(|error| match error {
                    OpfsSAHError::NotSupported => failure(format!("noStorage: {error}")),
                    error => failure(error),
                })?;
        // A try that failed part way left the pool paused.
        if pool.is_paused() {
            pool.resume().await.map_err(failure)?;
        }
        Ok(Self {
            name,
            pool: Some(pool),
        })
    }

    /// The caller checks the login and supplies its key in the same IndexedDB
    /// transaction as this synchronous open.
    pub fn open(&mut self, key: &[u8]) -> Result<IndexDb, JsValue> {
        let connection =
            Connection::open_with_flags_and_vfs(FILE, OpenFlags::default(), self.name.as_str())
                .map_err(failure)?;
        let key: &[u8; 32] = key.try_into().map_err(|_| failure("invalid index key"))?;
        // SQLCipher interprets this form as a raw 256-bit key.
        let mut literal = [b'\''; 67];
        literal[0] = b'x';
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let (pairs, _) = literal[2..66].as_chunks_mut::<2>();
        for (byte, hex) in key.iter().zip(pairs) {
            hex[0] = HEX[usize::from(byte >> 4)];
            hex[1] = HEX[usize::from(byte & 15)];
        }
        // SAFETY: the live connection belongs to this worker, and the codec
        // copies the supplied key before returning.
        let rc = unsafe {
            sqlite_wasm_rs::sqlite3_key(connection.handle(), literal.as_ptr().cast(), 67)
        };
        literal.fill(0);
        if rc != sqlite_wasm_rs::SQLITE_OK {
            return Err(failure(format!("could not key the search index: {rc}")));
        }
        connection
            .pragma_update(None, "temp_store", "MEMORY")
            .map_err(failure)?;
        // The pool has no shared memory for a write-ahead log.
        let index = Index::setup(connection, Journal::Truncate).map_err(failure)?;
        Ok(IndexDb {
            index: RefCell::new(Some(index)),
            pool: self.pool.take().expect("prepared pool"),
        })
    }
}

impl Drop for IndexPool {
    fn drop(&mut self) {
        if let Some(pool) = self.pool.take() {
            // SAFETY: this pool was not transferred to an open connection.
            if let Err(error) = unsafe { pool.uninstall() } {
                web_log(&format!(
                    "could not release the search index file handles: {error}"
                ));
            }
        }
    }
}

#[wasm_bindgen]
impl IndexDb {
    /// Answers a request, both as JSON (`dirac_index::model::Op` and
    /// `Reply`).
    pub fn handle(&self, op: &str) -> Result<String, JsValue> {
        let op: Op = serde_json::from_str(op).map_err(failure)?;
        let reply = match op {
            Op::Close => {
                self.close();
                Reply::Done
            }
            Op::Destroy => {
                self.destroy()?;
                Reply::Done
            }
            op => {
                let mut index = self.index.borrow_mut();
                let index = index
                    .as_mut()
                    .ok_or_else(|| failure("the index is closed"))?;
                index.handle(op).map_err(failure)?
            }
        };
        serde_json::to_string(&reply).map_err(failure)
    }

    /// Closes the database and lets go of its files, for another worker to
    /// open them.
    pub fn close(&self) {
        let index = self.index.borrow_mut().take();
        if let Some(index) = index {
            if let Err(error) = index.tidy() {
                web_log(&format!("could not tidy the search index: {error}"));
            }
            drop(index);
        }
        self.revoke();
    }

    /// Discards an ended login's handle, without issuing any SQLite query.
    pub fn revoke(&self) {
        drop(self.index.borrow_mut().take());
        // SAFETY: the only connection on this pool's VFS was just closed,
        // and nothing else in this worker uses it.
        if let Err(error) = unsafe { self.pool.uninstall() } {
            web_log(&format!("could not let go of the search index: {error}"));
        }
    }

    /// Deletes the index and everything in its pool, for an account that
    /// is removed or signed out. The worker script removes the emptied
    /// directory after this.
    pub fn destroy(&self) -> Result<(), JsValue> {
        let index = self.index.borrow_mut().take();
        drop(index);
        self.pool.clear().map_err(failure)?;
        // SAFETY: as in `close`.
        unsafe { self.pool.uninstall() }.map_err(failure)?;
        Ok(())
    }
}

/// The directory of the index of the login whose stores are at
/// `location`, for the worker script (`dirac_index::web_directory`).
#[wasm_bindgen(js_name = indexDirectory)]
pub fn index_directory(location: &str) -> String {
    dirac_index::web_directory(location)
}

/// The Web Lock of the index in `directory` (`dirac_index::web_lock`).
#[wasm_bindgen(js_name = indexLock)]
pub fn index_lock(directory: &str) -> String {
    dirac_index::web_lock(directory)
}

fn web_log(message: &str) {
    web_sys_console_warn(message);
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = warn)]
    fn web_sys_console_warn(message: &str);
}
