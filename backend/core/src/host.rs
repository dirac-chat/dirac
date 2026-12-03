//! What the backend needs from the process it runs in. Everything else in
//! this crate is the same on every host.

use dirac_index::model::{Op, Reply};
use dirac_protocol::{Capability, HostKind, search::IndexUnavailable};
use matrix_sdk::{SendOutsideWasm, SyncOutsideWasm, async_trait};

/// Why a host could not answer a request to the search index.
#[derive(Clone, Debug)]
pub enum IndexFailure {
    /// It has no index to answer with, and says why.
    Unavailable(IndexUnavailable),
    Failed(String),
}

/// Storage and identity of a host. Small values (the account registry, each
/// account's session) go through `load` and `save`; the SDK's own stores are
/// opened by the backend at `store_location`.
#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
pub trait Host: SendOutsideWasm + SyncOutsideWasm + 'static {
    fn kind(&self) -> HostKind;

    fn capabilities(&self) -> Vec<Capability>;

    /// The name new devices get when a login does not give one.
    fn device_name(&self) -> String;

    /// Where the SDK stores of one account live: a directory on native, a
    /// database name on the web.
    fn store_location(&self, slot: &str) -> String;

    /// Deletes everything at `store_location`.
    async fn delete_stores(&self, slot: &str) -> Result<(), String>;

    async fn load(&self, key: &str) -> Result<Option<String>, String>;

    async fn save(&self, key: &str, value: &str) -> Result<(), String>;

    async fn remove(&self, key: &str) -> Result<(), String>;

    /// Tells the host what its media route needs to fetch an account's
    /// media, or that the account has none any more. Hosts that serve media
    /// through the backend itself have nothing to do here.
    async fn set_media_session(
        &self,
        _slot: &str,
        _session: Option<MediaSession>,
    ) -> Result<(), String> {
        Ok(())
    }

    /// Takes a file the UI handed to the host, by the name the host gave it.
    /// The file is gone from the host afterwards.
    async fn take_file(&self, _id: &str) -> Option<Vec<u8>> {
        None
    }

    /// Opens an address in the system's browser, for single sign-on. Only
    /// hosts that offer `ssoLoopback` can.
    fn open_url(&self, _url: &str) -> Result<(), String> {
        Err("this host cannot open a browser".to_owned())
    }

    /// Leaves a file the backend made for the UI (a key export) in the file
    /// `id` the host reserved for it, for the host to save where the user
    /// picks: the UI never holds it. Fails when the host reserved no such
    /// file, or filled it already. Only the apps reserve files.
    async fn fill_file(&self, _id: &str, _data: Vec<u8>) -> Result<(), String> {
        Err("this host keeps no files for the UI".to_owned())
    }

    /// Whether the host runs the key derivation of room key exports, the
    /// 500,000 rounds of PBKDF2 a passphrase takes, outside the backend's
    /// own thread (`pbkdf2_sha512`). The web host must: there the backend
    /// shares one thread with an account's sync, which the rounds would stall
    /// for seconds. Elsewhere the SDK runs them on a thread of their own.
    fn derives_key_exports(&self) -> bool {
        false
    }

    /// PBKDF2 with HMAC-SHA-512 of `passphrase`, 64 bytes long, on a host
    /// that `derives_key_exports`.
    async fn pbkdf2_sha512(
        &self,
        _passphrase: &str,
        _salt: &[u8],
        _rounds: u32,
    ) -> Result<Vec<u8>, String> {
        Err("this host does not derive keys".to_owned())
    }

    /// Whether the host keeps the accounts' search indexes itself
    /// (`search_index`). Otherwise the backend keeps each in a file at the
    /// account's `store_location`, where it can.
    fn keeps_search_index(&self) -> bool {
        false
    }

    /// Answers a request to the search index of the account in `slot`, on a
    /// host that `keeps_search_index`. The index goes with the account's
    /// stores (`delete_stores`).
    async fn search_index(&self, _slot: &str, _op: Op) -> Result<Reply, IndexFailure> {
        Err(IndexFailure::Unavailable(IndexUnavailable::NoStorage))
    }

    /// Deletes whatever search index the account in `slot` may have left,
    /// on a host that `keeps_search_index`: a login runs this before its
    /// index opens, in case the slot's last account could not delete its
    /// own. Fails while the host cannot tell whether one is left.
    async fn clear_search_index(&self, _slot: &str) -> Result<(), IndexFailure> {
        Ok(())
    }

    /// Changes each time the search index of the account in `slot` comes
    /// or goes, on a host that `keeps_search_index`: the index's state is
    /// read again then. `None` where nothing tells.
    fn search_index_events(&self, _slot: &str) -> Option<tokio::sync::watch::Receiver<u64>> {
        None
    }

    /// The proxy every request to a homeserver goes through, as a URL
    /// (`http://`, `socks5://` or `socks5h://`). Only native hosts have one;
    /// in a browser the browser decides.
    fn proxy(&self) -> Option<String> {
        None
    }
}

/// What a host needs to fetch an account's media from its homeserver.
#[derive(Clone, Debug)]
pub struct MediaSession {
    /// The homeserver's base URL.
    pub homeserver: String,
    pub access_token: String,
}

#[cfg(not(target_family = "wasm"))]
pub mod native {
    //! A host that keeps everything under one directory.

    use std::{
        collections::{HashMap, HashSet},
        path::{Path, PathBuf},
        sync::{Arc, Mutex},
        time::{Duration, Instant},
    };

    use dirac_protocol::{Capability, HostKind};
    use matrix_sdk::async_trait;

    use super::Host;

    /// A file handed to the host: its bytes, where it is on disk, or a copy
    /// on disk that is the host's to delete.
    enum Staged {
        Bytes(Vec<u8>),
        Path(PathBuf),
        Copy(PathBuf),
    }

    /// Opens an address in the system's browser.
    pub type Opener = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

    pub struct DirHost {
        root: PathBuf,
        device_name: String,
        proxy: Option<String>,
        opener: Option<Opener>,
        files: Mutex<HashMap<String, Staged>>,
        /// Files reserved for the backend to fill (`fill_file`).
        reserved: Mutex<HashSet<String>>,
    }

    impl DirHost {
        pub fn new(root: impl Into<PathBuf>, device_name: impl Into<String>) -> Self {
            Self {
                root: root.into(),
                device_name: device_name.into(),
                proxy: None,
                opener: None,
                files: Mutex::new(HashMap::new()),
                reserved: Mutex::new(HashSet::new()),
            }
        }

        /// Opens addresses in the system's browser this way, which makes
        /// single sign-on through a loopback address available.
        pub fn with_opener(mut self, opener: Opener) -> Self {
            self.opener = Some(opener);
            self
        }

        /// Sends every request to a homeserver through this proxy.
        pub fn with_proxy(mut self, proxy: Option<String>) -> Self {
            self.proxy = proxy;
            self
        }

        /// Hands the host a file for a command to name by `id`.
        pub fn put_file(&self, id: impl Into<String>, data: Vec<u8>) {
            self.files
                .lock()
                .unwrap()
                .insert(id.into(), Staged::Bytes(data));
        }

        /// Reserves the file `id` for the backend to fill once
        /// (`Host::fill_file`). Taking it, filled or not, ends the
        /// reservation.
        pub fn reserve_file(&self, id: impl Into<String>) {
            self.reserved.lock().unwrap().insert(id.into());
        }

        /// Hands the host a file on disk for a command to name by `id`. It
        /// is read when the command takes it, not before.
        pub fn put_path(&self, id: impl Into<String>, path: impl Into<PathBuf>) {
            self.files
                .lock()
                .unwrap()
                .insert(id.into(), Staged::Path(path.into()));
        }

        /// Hands the host a copy of a file, made for it alone: the copy is
        /// read when the command takes it, and deleted then.
        pub fn put_copy(&self, id: impl Into<String>, path: impl Into<PathBuf>) {
            self.files
                .lock()
                .unwrap()
                .insert(id.into(), Staged::Copy(path.into()));
        }

        fn value_path(&self, key: &str) -> PathBuf {
            let name: String = key
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            self.root.join("values").join(format!("{name}.json"))
        }
    }

    async fn read_staged(path: &std::path::Path) -> Option<Vec<u8>> {
        match tokio::fs::read(path).await {
            Ok(data) => Some(data),
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not read a staged file");
                None
            }
        }
    }

    #[async_trait]
    impl Host for DirHost {
        fn kind(&self) -> HostKind {
            HostKind::Native
        }

        fn capabilities(&self) -> Vec<Capability> {
            let mut capabilities = vec![Capability::MediaCache];
            if self.opener.is_some() {
                capabilities.push(Capability::SsoLoopback);
            }
            capabilities
        }

        fn device_name(&self) -> String {
            self.device_name.clone()
        }

        fn store_location(&self, slot: &str) -> String {
            self.root
                .join("stores")
                .join(slot)
                .to_string_lossy()
                .into_owned()
        }

        async fn delete_stores(&self, slot: &str) -> Result<(), String> {
            // The SDK closes the last of a client's store files a moment
            // after the client goes: under a second after a logout, or
            // longer on a busy device. Windows does not delete a file that
            // is open, so a deletion that fails is tried again for a while.
            // Linux and Android do, and a database closed after its files
            // went deletes its write-ahead log by name: that of the new
            // stores a login right after has made in the same place. There
            // the deletion waits for the files to be closed.
            const PATIENCE: Duration = Duration::from_secs(5);
            const CLOSING_PATIENCE: Duration = Duration::from_secs(10);
            const NAP: Duration = Duration::from_millis(100);
            let dir = self.root.join("stores").join(slot);
            let started = Instant::now();
            while open_in(&dir) {
                if started.elapsed() >= CLOSING_PATIENCE {
                    tracing::warn!("deleting stores whose files are still open");
                    break;
                }
                tokio::time::sleep(NAP).await;
            }
            let started = Instant::now();
            loop {
                match std::fs::remove_dir_all(&dir) {
                    Ok(()) => return Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                    Err(e) if started.elapsed() >= PATIENCE => return Err(e.to_string()),
                    Err(_) => tokio::time::sleep(NAP).await,
                }
            }
        }

        async fn load(&self, key: &str) -> Result<Option<String>, String> {
            match std::fs::read_to_string(self.value_path(key)) {
                Ok(value) => Ok(Some(value)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }

        async fn save(&self, key: &str, value: &str) -> Result<(), String> {
            let path = self.value_path(key);
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            // Write beside the target and rename, so a crash never leaves a
            // half-written registry or session behind.
            let tmp = path.with_extension("tmp");
            std::fs::write(&tmp, value).map_err(|e| e.to_string())?;
            std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
        }

        async fn remove(&self, key: &str) -> Result<(), String> {
            match std::fs::remove_file(self.value_path(key)) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            }
        }

        async fn take_file(&self, id: &str) -> Option<Vec<u8>> {
            self.reserved.lock().unwrap().remove(id);
            let staged = self.files.lock().unwrap().remove(id)?;
            match staged {
                Staged::Bytes(data) => Some(data),
                Staged::Path(path) => read_staged(&path).await,
                Staged::Copy(path) => {
                    let data = read_staged(&path).await;
                    if let Err(error) = tokio::fs::remove_file(&path).await {
                        tracing::warn!(path = %path.display(), %error, "could not delete a staged copy");
                    }
                    data
                }
            }
        }

        fn proxy(&self) -> Option<String> {
            self.proxy.clone()
        }

        async fn fill_file(&self, id: &str, data: Vec<u8>) -> Result<(), String> {
            // The reservation goes as the file comes, both under its lock:
            // a file is filled once, and only one that was reserved.
            let mut reserved = self.reserved.lock().unwrap();
            if !reserved.remove(id) {
                return Err(format!("no file {id} was reserved"));
            }
            self.files
                .lock()
                .unwrap()
                .insert(id.to_owned(), Staged::Bytes(data));
            Ok(())
        }

        fn open_url(&self, url: &str) -> Result<(), String> {
            match &self.opener {
                Some(open) => open(url),
                None => Err("this host cannot open a browser".to_owned()),
            }
        }
    }

    /// Whether this process has a file open in `dir`.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn open_in(dir: &Path) -> bool {
        let Ok(dir) = std::fs::canonicalize(dir) else {
            return false;
        };
        let Ok(open) = std::fs::read_dir("/proc/self/fd") else {
            return false;
        };
        open.flatten()
            .any(|fd| std::fs::read_link(fd.path()).is_ok_and(|file| file.starts_with(&dir)))
    }

    /// Not known here: Windows refuses to delete an open file instead.
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    fn open_in(_dir: &Path) -> bool {
        false
    }

    #[cfg(all(test, unix))]
    mod tests {
        use std::{fs, os::unix::fs::PermissionsExt, time::Duration};

        use super::{DirHost, Host};

        #[tokio::test]
        async fn stores_that_cannot_go_yet_go_once_they_can() {
            let root =
                std::env::temp_dir().join(format!("dirac-host-test-{}", crate::util::random_id()));
            let stores = root.join("stores");
            fs::create_dir_all(stores.join("slot")).unwrap();
            fs::write(stores.join("slot").join("store.sqlite3"), b"x").unwrap();
            let host = DirHost::new(&root, "Dirac test");

            // Without the right to change `stores`, the slot's directory
            // cannot leave it, as an open file cannot go on Windows.
            fs::set_permissions(&stores, fs::Permissions::from_mode(0o500)).unwrap();
            let allow = {
                let stores = stores.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    fs::set_permissions(&stores, fs::Permissions::from_mode(0o700)).unwrap();
                })
            };
            let deleted = host.delete_stores("slot").await;
            allow.await.unwrap();
            assert_eq!(deleted, Ok(()));
            assert!(!stores.join("slot").exists());
            fs::remove_dir_all(&root).unwrap();
        }

        #[cfg(any(target_os = "linux", target_os = "android"))]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn stores_go_once_their_files_are_closed() {
            let root =
                std::env::temp_dir().join(format!("dirac-host-test-{}", crate::util::random_id()));
            let slot = root.join("stores").join("slot");
            fs::create_dir_all(&slot).unwrap();
            let file = fs::File::create(slot.join("store.sqlite3")).unwrap();
            let host = std::sync::Arc::new(DirHost::new(&root, "Dirac test"));
            let deleting = tokio::spawn({
                let host = host.clone();
                async move { host.delete_stores("slot").await }
            });
            // Time for a deletion that does not wait to go ahead; one that
            // waits passes whatever the time.
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(slot.exists(), "kept while a file in it is open");
            drop(file);
            let deleted = tokio::time::timeout(Duration::from_secs(60), deleting)
                .await
                .expect("deleted once the file is closed")
                .unwrap();
            assert_eq!(deleted, Ok(()));
            assert!(!slot.exists());
            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[cfg(test)]
    mod reserved {
        use super::{DirHost, Host};

        /// The backend fills only a file the host reserved, once, and the
        /// file is gone once taken.
        #[tokio::test]
        async fn only_a_reserved_file_is_filled_once() {
            let root = std::env::temp_dir().join("dirac-host-reserved-test");
            let host = DirHost::new(&root, "Dirac test");
            assert!(host.fill_file("export", b"keys".to_vec()).await.is_err());
            assert_eq!(host.take_file("export").await, None);

            host.reserve_file("export");
            host.fill_file("export", b"keys".to_vec()).await.unwrap();
            assert!(
                host.fill_file("export", b"other".to_vec()).await.is_err(),
                "a file is filled once"
            );
            assert_eq!(host.take_file("export").await, Some(b"keys".to_vec()));
            assert_eq!(host.take_file("export").await, None, "taken once");

            // Taking a reserved file that was never filled ends the
            // reservation too.
            host.reserve_file("unused");
            assert_eq!(host.take_file("unused").await, None);
            assert!(host.fill_file("unused", b"keys".to_vec()).await.is_err());
        }
    }
}

#[cfg(test)]
pub(crate) mod flaky {
    //! A host for unit tests whose writes and deletions fail on demand.

    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    use dirac_protocol::{Capability, HostKind};
    use matrix_sdk::async_trait;

    use super::{Host, MediaSession, native::DirHost};

    pub(crate) struct FlakyHost {
        pub inner: DirHost,
        /// Saving the value of a key that starts with this fails.
        pub fail_save: std::sync::Mutex<Option<String>>,
        pub fail_delete: AtomicBool,
        /// Deleting the stores never finishes, as a browser's can hang.
        pub hang_delete: AtomicBool,
    }

    impl FlakyHost {
        pub fn new(dir: &std::path::Path) -> Arc<Self> {
            Arc::new(Self {
                inner: DirHost::new(dir, "Dirac test"),
                fail_save: Default::default(),
                fail_delete: AtomicBool::new(false),
                hang_delete: AtomicBool::new(false),
            })
        }

        pub fn fail_saving(&self, prefix: Option<&str>) {
            *self.fail_save.lock().unwrap() = prefix.map(str::to_owned);
        }

        pub fn fail_deleting(&self, fail: bool) {
            self.fail_delete.store(fail, Ordering::SeqCst);
        }

        pub fn hang_deleting(&self, hang: bool) {
            self.hang_delete.store(hang, Ordering::SeqCst);
        }
    }

    #[async_trait]
    impl Host for FlakyHost {
        fn kind(&self) -> HostKind {
            self.inner.kind()
        }

        fn capabilities(&self) -> Vec<Capability> {
            self.inner.capabilities()
        }

        fn device_name(&self) -> String {
            self.inner.device_name()
        }

        fn store_location(&self, slot: &str) -> String {
            self.inner.store_location(slot)
        }

        async fn delete_stores(&self, slot: &str) -> Result<(), String> {
            if self.fail_delete.load(Ordering::SeqCst) {
                return Err("the stores are still open".to_owned());
            }
            if self.hang_delete.load(Ordering::SeqCst) {
                std::future::pending::<()>().await;
            }
            self.inner.delete_stores(slot).await
        }

        async fn load(&self, key: &str) -> Result<Option<String>, String> {
            self.inner.load(key).await
        }

        async fn save(&self, key: &str, value: &str) -> Result<(), String> {
            let failing = self.fail_save.lock().unwrap().clone();
            if failing.is_some_and(|prefix| key.starts_with(&prefix)) {
                return Err("the disk is full".to_owned());
            }
            self.inner.save(key, value).await
        }

        async fn remove(&self, key: &str) -> Result<(), String> {
            self.inner.remove(key).await
        }

        async fn set_media_session(
            &self,
            slot: &str,
            session: Option<MediaSession>,
        ) -> Result<(), String> {
            self.inner.set_media_session(slot, session).await
        }
    }
}
