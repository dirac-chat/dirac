//! What the backend needs from the process it runs in. Everything else in
//! this crate is the same on every host.

use dirac_protocol::{Capability, HostKind};
use matrix_sdk::{SendOutsideWasm, SyncOutsideWasm, async_trait};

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

    use std::{collections::HashMap, path::PathBuf, sync::Mutex};

    use dirac_protocol::{Capability, HostKind};
    use matrix_sdk::async_trait;

    use super::Host;

    pub struct DirHost {
        root: PathBuf,
        device_name: String,
        files: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl DirHost {
        pub fn new(root: impl Into<PathBuf>, device_name: impl Into<String>) -> Self {
            Self {
                root: root.into(),
                device_name: device_name.into(),
                files: Mutex::new(HashMap::new()),
            }
        }

        /// Hands the host a file for a command to name by `id`.
        pub fn put_file(&self, id: impl Into<String>, data: Vec<u8>) {
            self.files.lock().unwrap().insert(id.into(), data);
        }

        fn value_path(&self, key: &str) -> PathBuf {
            let name: String = key
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            self.root.join("values").join(format!("{name}.json"))
        }
    }

    #[async_trait]
    impl Host for DirHost {
        fn kind(&self) -> HostKind {
            HostKind::Native
        }

        fn capabilities(&self) -> Vec<Capability> {
            vec![Capability::MediaCache]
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
            match std::fs::remove_dir_all(self.root.join("stores").join(slot)) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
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
            self.files.lock().unwrap().remove(id)
        }
    }
}
