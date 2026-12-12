//! Keeps the key of the browser tabs' certificate where the system keeps
//! secrets: Windows' Credential Manager, macOS' keychain, and on Linux the
//! Secret Service (GNOME Keyring, KWallet, KeePassXC). On a Linux without
//! one, or with one that is locked when the key is made, it is a file only
//! the user can read, as the tabs' name and sessions are.
//!
//! None of it ever asks the user for anything: what cannot be read without
//! a question is not there for now ([`Found::Locked`]), and the tabs stay on
//! HTTP.

use std::path::Path;

use dirac_host_server::auth::write_private;

/// What every entry is listed under; which one, by the certificate's site.
const SERVICE: &str = "Dirac browser tabs";

/// What is kept under a name.
#[derive(Debug, PartialEq, Eq)]
pub enum Found {
    Key(Vec<u8>),
    /// It is there, or may be, and cannot be read for now.
    Locked,
    Nothing,
}

/// Keeps `key` for `site`, in the system's store or else in `file`.
pub async fn keep(site: &str, key: &[u8], file: &Path) -> Result<(), String> {
    match system::keep(site, key).await {
        Ok(()) => return Ok(()),
        Err(error) => tracing::info!(%error, "the tabs' key is kept in a file"),
    }
    use base64::{Engine, engine::general_purpose::STANDARD};
    write_private(file, &STANDARD.encode(key), false)
        .map_err(|e| format!("could not keep the tabs' key: {e}"))
}

pub async fn read(site: &str, file: &Path) -> Found {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if let Ok(text) = std::fs::read_to_string(file)
        && let Ok(key) = STANDARD.decode(text.trim())
    {
        return Found::Key(key);
    }
    system::read(site).await
}

/// Deletes the key of `site` wherever it is kept.
pub async fn forget(site: &str, file: &Path) {
    let _ = std::fs::remove_file(file);
    if let Err(error) = system::forget(site).await {
        tracing::info!(%error, "the tabs' key is not deleted from the system's store");
    }
}

#[cfg(windows)]
mod system {
    use windows_sys::Win32::{
        Foundation::{ERROR_NOT_FOUND, GetLastError},
        Security::Credentials::{
            CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
            CredReadW, CredWriteW,
        },
    };

    use super::{Found, SERVICE};

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    fn target(site: &str) -> Vec<u16> {
        wide(&format!("{SERVICE}/{site}"))
    }

    pub async fn keep(site: &str, key: &[u8]) -> Result<(), String> {
        let (mut target, mut user) = (target(site), wide(site));
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: key.len() as u32,
            CredentialBlob: key.as_ptr().cast_mut(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: user.as_mut_ptr(),
            // SAFETY: the rest are numbers and pointers that may be null.
            ..unsafe { std::mem::zeroed() }
        };
        // SAFETY: everything the credential points to outlives the call,
        // which only reads it.
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }

    pub async fn read(site: &str) -> Found {
        let mut found: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: the name outlives the call; what it gives is copied and
        // freed.
        unsafe {
            if CredReadW(target(site).as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) == 0 {
                return if GetLastError() == ERROR_NOT_FOUND {
                    Found::Nothing
                } else {
                    Found::Locked
                };
            }
            let key = std::slice::from_raw_parts(
                (*found).CredentialBlob,
                (*found).CredentialBlobSize as usize,
            )
            .to_vec();
            CredFree(found.cast());
            Found::Key(key)
        }
    }

    pub async fn forget(site: &str) -> Result<(), String> {
        // SAFETY: the name outlives the call.
        unsafe {
            if CredDeleteW(target(site).as_ptr(), CRED_TYPE_GENERIC, 0) == 0
                && GetLastError() != ERROR_NOT_FOUND
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod system {
    use security_framework::{
        os::macos::keychain::SecKeychain,
        passwords::{delete_generic_password, get_generic_password, set_generic_password},
    };
    use security_framework_sys::base::errSecItemNotFound;

    use super::{Found, SERVICE};

    pub async fn keep(site: &str, key: &[u8]) -> Result<(), String> {
        let _quiet = SecKeychain::disable_user_interaction().map_err(|e| e.to_string())?;
        set_generic_password(SERVICE, site, key).map_err(|e| e.to_string())
    }

    pub async fn read(site: &str) -> Found {
        // A keychain that is locked, or another build of the app asking,
        // would have macOS ask the user.
        let Ok(_quiet) = SecKeychain::disable_user_interaction() else {
            return Found::Locked;
        };
        match get_generic_password(SERVICE, site) {
            Ok(key) => Found::Key(key),
            Err(error) if error.code() == errSecItemNotFound => Found::Nothing,
            Err(_) => Found::Locked,
        }
    }

    pub async fn forget(site: &str) -> Result<(), String> {
        let _quiet = SecKeychain::disable_user_interaction().map_err(|e| e.to_string())?;
        match delete_generic_password(SERVICE, site) {
            Err(error) if error.code() != errSecItemNotFound => Err(error.to_string()),
            _ => Ok(()),
        }
    }
}

/// The Secret Service (specifications.freedesktop.org/secret-service), over
/// the session bus.
#[cfg(target_os = "linux")]
mod system {
    use std::{collections::HashMap, time::Duration};

    use zbus::{Connection, ObjectPath, OwnedObjectPath, OwnedVariant, Proxy, Variant};

    use super::{Found, SERVICE};

    const BUS: &str = "org.freedesktop.secrets";
    const ROOT: &str = "/org/freedesktop/secrets";
    /// How long the service may take to answer.
    const PATIENCE: Duration = Duration::from_secs(5);

    /// A secret as the service sends it: the session, two parts of its
    /// encryption (none here: the bus is the user's own), and its type.
    type Secret = (OwnedObjectPath, Vec<u8>, Vec<u8>, String);

    struct Service {
        bus: Connection,
        session: OwnedObjectPath,
    }

    fn none(path: &ObjectPath<'_>) -> bool {
        path.as_str() == "/"
    }

    impl Service {
        async fn proxy(&self, path: &ObjectPath<'_>, interface: &str) -> zbus::Result<Proxy<'_>> {
            Proxy::new(
                &self.bus,
                BUS,
                path.to_owned(),
                format!("org.freedesktop.Secret.{interface}"),
            )
            .await
        }

        async fn root(&self) -> zbus::Result<Proxy<'_>> {
            self.proxy(&ObjectPath::from_static_str_unchecked(ROOT), "Service")
                .await
        }

        async fn open() -> zbus::Result<Self> {
            let bus = Connection::session().await?;
            let root = Proxy::new(&bus, BUS, ROOT, "org.freedesktop.Secret.Service").await?;
            let (_, session): (OwnedVariant, OwnedObjectPath) = root
                .call("OpenSession", &("plain", Variant::from("")))
                .await?;
            drop(root);
            Ok(Self { bus, session })
        }

        /// The entries of `site` that can be read, and those that cannot.
        async fn items(
            &self,
            site: &str,
        ) -> zbus::Result<(Vec<OwnedObjectPath>, Vec<OwnedObjectPath>)> {
            self.root()
                .await?
                .call("SearchItems", &(attributes(site),))
                .await
        }
    }

    fn attributes(site: &str) -> HashMap<&str, &str> {
        HashMap::from([("service", SERVICE), ("site", site)])
    }

    async fn within<T>(
        what: impl std::future::Future<Output = zbus::Result<T>>,
    ) -> Result<T, String> {
        tokio::time::timeout(PATIENCE, what)
            .await
            .map_err(|_| "the Secret Service does not answer".to_owned())?
            .map_err(|e| e.to_string())
    }

    pub async fn keep(site: &str, key: &[u8]) -> Result<(), String> {
        let made = within(async {
            let service = Service::open().await?;
            let root = service.root().await?;
            let collection: OwnedObjectPath = root.call("ReadAlias", &("default",)).await?;
            if none(&collection) {
                return Ok(Err("the Secret Service has no default collection"));
            }
            let collection = service.proxy(&collection, "Collection").await?;
            if collection.get_property::<bool>("Locked").await? {
                return Ok(Err("the Secret Service is locked"));
            }
            let properties: HashMap<&str, Variant<'_>> = HashMap::from([
                (
                    "org.freedesktop.Secret.Item.Label",
                    Variant::from(format!("{SERVICE} ({site})")),
                ),
                (
                    "org.freedesktop.Secret.Item.Attributes",
                    Variant::from(attributes(site)),
                ),
            ]);
            let secret = (
                &service.session,
                Vec::<u8>::new(),
                key.to_vec(),
                "application/octet-stream",
            );
            let (item, _): (OwnedObjectPath, OwnedObjectPath) = collection
                .call("CreateItem", &(properties, secret, true))
                .await?;
            // It would ask the user first.
            Ok(if none(&item) {
                Err("the Secret Service asks")
            } else {
                Ok(())
            })
        })
        .await?;
        made.map_err(str::to_owned)
    }

    pub async fn read(site: &str) -> Found {
        let found = within(async {
            let service = Service::open().await?;
            let (open, locked) = service.items(site).await?;
            let Some(item) = open.first() else {
                return Ok(if locked.is_empty() {
                    Found::Nothing
                } else {
                    Found::Locked
                });
            };
            let item = service.proxy(item, "Item").await?;
            let (secret,): (Secret,) = item
                .call_method("GetSecret", &(&service.session,))
                .await?
                .body()
                .deserialize()?;
            Ok(Found::Key(secret.2))
        });
        // A desktop still starting may not have it yet.
        found.await.unwrap_or(Found::Locked)
    }

    pub async fn forget(site: &str) -> Result<(), String> {
        within(async {
            let service = Service::open().await?;
            let (open, locked) = service.items(site).await?;
            for item in open.iter().chain(&locked) {
                let item = service.proxy(item, "Item").await?;
                let _: OwnedObjectPath = item.call("Delete", &()).await?;
            }
            Ok(())
        })
        .await
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
mod system {
    use super::Found;

    pub async fn keep(_site: &str, _key: &[u8]) -> Result<(), String> {
        Err("this system has no store for it".to_owned())
    }

    pub async fn read(_site: &str) -> Found {
        Found::Nothing
    }

    pub async fn forget(_site: &str) -> Result<(), String> {
        Ok(())
    }
}
