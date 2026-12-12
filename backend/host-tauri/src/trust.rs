//! Asks the system to trust one certificate: the one the app made itself
//! for its browser tabs (`dirac_host_server::https`), which can sign no
//! other. Only ever for this user, never for the whole computer, and only
//! where the browsers of each system look:
//!
//! - Windows: the user's "Trusted Root Certification Authorities", where a
//!   certificate that is no authority is trusted as itself. Windows asks the
//!   user, for adding it and for removing it. Chrome, Edge and Firefox.
//! - macOS: the user's trust settings. macOS asks for the user's password or
//!   fingerprint, for both. Safari, Chrome and Firefox.
//! - Linux: there is no one place. Chrome, Chromium, Edge, Brave and the like
//!   share a certificate store (NSS) in the user's home, those in a Snap or
//!   Flatpak each have their own, and Firefox and the browsers made from it
//!   have one in every profile and read no other, so all of these are
//!   written. None of them asks anything. They are written with the system's
//!   own NSS, which the browsers of the system read them with: a store
//!   another version wrote may not count for them. A browser that runs takes
//!   the certificate at once if it was never shown it before, else once it
//!   starts again. A browser or profile that comes later gets it by
//!   [`spread`].

/// Why a certificate is not trusted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The user said no to the system's question.
    Declined,
    Failed(String),
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Declined => f.write_str("the system's question was declined"),
            Self::Failed(why) => f.write_str(why),
        }
    }
}

/// Whether the system asks the user before it trusts a certificate.
pub const ASKS: bool = cfg!(any(windows, target_os = "macos"));

pub use system::{trust, trusted, untrust};

#[cfg(target_os = "linux")]
pub use system::spread;

#[cfg(windows)]
mod system {
    use windows_sys::Win32::{
        Foundation::{ERROR_CANCELLED, GetLastError},
        Security::Cryptography::{
            CERT_CONTEXT, CERT_FIND_EXISTING, CERT_OPEN_STORE_FLAGS,
            CERT_STORE_ADD_REPLACE_EXISTING, CERT_STORE_MAXIMUM_ALLOWED_FLAG,
            CERT_STORE_PROV_SYSTEM_W, CERT_STORE_READONLY_FLAG, CERT_SYSTEM_STORE_CURRENT_USER_ID,
            CERT_SYSTEM_STORE_LOCATION_SHIFT, CertAddEncodedCertificateToStore, CertCloseStore,
            CertCreateCertificateContext, CertDeleteCertificateFromStore,
            CertFindCertificateInStore, CertFreeCertificateContext, CertOpenStore, HCERTSTORE,
            X509_ASN_ENCODING,
        },
    };

    use super::Refusal;

    fn last(what: &str) -> Refusal {
        // SAFETY: reads the calling thread's last error.
        match unsafe { GetLastError() } {
            ERROR_CANCELLED => Refusal::Declined,
            code => Refusal::Failed(format!(
                "{what}: {}",
                std::io::Error::from_raw_os_error(code as i32)
            )),
        }
    }

    /// The user's store of trusted roots.
    struct Roots(HCERTSTORE);

    impl Roots {
        fn open(flags: CERT_OPEN_STORE_FLAGS) -> Result<Self, Refusal> {
            let name: Vec<u16> = "Root\0".encode_utf16().collect();
            // SAFETY: `name` is a wide string that ends in a zero and
            // outlives the call.
            let store = unsafe {
                CertOpenStore(
                    CERT_STORE_PROV_SYSTEM_W,
                    0,
                    0,
                    (CERT_SYSTEM_STORE_CURRENT_USER_ID << CERT_SYSTEM_STORE_LOCATION_SHIFT) | flags,
                    name.as_ptr().cast(),
                )
            };
            if store.is_null() {
                return Err(last("the user's trusted certificates cannot be opened"));
            }
            Ok(Self(store))
        }

        /// The context of `certificate` in this store, to be freed or
        /// deleted by the caller; null if it is not there.
        fn find(&self, certificate: &[u8]) -> Result<*mut CERT_CONTEXT, Refusal> {
            // SAFETY: the context is made from the bytes given, used for the
            // search alone, and freed.
            unsafe {
                let wanted = CertCreateCertificateContext(
                    X509_ASN_ENCODING,
                    certificate.as_ptr(),
                    certificate.len() as u32,
                );
                if wanted.is_null() {
                    return Err(last("not a certificate"));
                }
                let found = CertFindCertificateInStore(
                    self.0,
                    X509_ASN_ENCODING,
                    0,
                    CERT_FIND_EXISTING,
                    wanted.cast(),
                    std::ptr::null(),
                );
                CertFreeCertificateContext(wanted);
                Ok(found)
            }
        }
    }

    impl Drop for Roots {
        fn drop(&mut self) {
            // SAFETY: the store is open and closed once.
            unsafe { CertCloseStore(self.0, 0) };
        }
    }

    pub fn trusted(certificate: &[u8]) -> bool {
        let found = Roots::open(CERT_STORE_READONLY_FLAG).and_then(|roots| roots.find(certificate));
        match found {
            Ok(found) if !found.is_null() => {
                // SAFETY: `find` gave the context to this function.
                unsafe { CertFreeCertificateContext(found) };
                true
            }
            _ => false,
        }
    }

    /// Returns once the user answered Windows' question.
    pub fn trust(certificate: &[u8], _name: &str) -> Result<(), Refusal> {
        let roots = Roots::open(CERT_STORE_MAXIMUM_ALLOWED_FLAG)?;
        // SAFETY: the bytes outlive the call, and no context is asked for.
        let added = unsafe {
            CertAddEncodedCertificateToStore(
                roots.0,
                X509_ASN_ENCODING,
                certificate.as_ptr(),
                certificate.len() as u32,
                CERT_STORE_ADD_REPLACE_EXISTING,
                std::ptr::null_mut(),
            )
        };
        if added == 0 {
            return Err(last("Windows did not take the certificate"));
        }
        Ok(())
    }

    /// Returns once the user answered Windows' question.
    pub fn untrust(certificate: &[u8], _name: &str) -> Result<(), Refusal> {
        let roots = Roots::open(CERT_STORE_MAXIMUM_ALLOWED_FLAG)?;
        let found = roots.find(certificate)?;
        // SAFETY: deleting frees the context, also when it fails.
        if !found.is_null() && unsafe { CertDeleteCertificateFromStore(found) } == 0 {
            return Err(last("Windows did not remove the certificate"));
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod system {
    use core_foundation::base::TCFType;
    use security_framework::{
        base::Error,
        certificate::SecCertificate,
        item::{AddRef, ItemAddOptions, ItemAddValue, ItemClass, ItemSearchOptions},
        trust_settings::{Domain, TrustSettings},
    };
    use security_framework_sys::{
        base::{SecCertificateRef, errSecDuplicateItem, errSecItemNotFound, errSecSuccess},
        trust_settings::{SecTrustSettingsDomain, kSecTrustSettingsDomainUser},
    };

    use super::Refusal;

    /// What the system says when the user cancels its question.
    const USER_CANCELED: i32 = -128;
    const AUTHORIZATION_CANCELED: i32 = -60006;

    unsafe extern "C" {
        fn SecTrustSettingsRemoveTrustSettings(
            certificate: SecCertificateRef,
            domain: SecTrustSettingsDomain,
        ) -> i32;
    }

    fn refused(error: Error) -> Refusal {
        match error.code() {
            USER_CANCELED | AUTHORIZATION_CANCELED => Refusal::Declined,
            _ => Refusal::Failed(error.to_string()),
        }
    }

    pub fn trusted(certificate: &[u8]) -> bool {
        let Ok(settings) = TrustSettings::new(Domain::User).iter() else {
            return false;
        };
        settings
            .into_iter()
            .any(|each: SecCertificate| each.to_der() == certificate)
    }

    /// Returns once the user answered macOS' question.
    pub fn trust(certificate: &[u8], _name: &str) -> Result<(), Refusal> {
        let certificate = SecCertificate::from_der(certificate).map_err(refused)?;
        // Browsers look for trusted certificates in the user's keychain.
        let added =
            ItemAddOptions::new(ItemAddValue::Ref(AddRef::Certificate(certificate.clone()))).add();
        match added {
            Err(error) if error.code() != errSecDuplicateItem => return Err(refused(error)),
            _ => {}
        }
        TrustSettings::new(Domain::User)
            .set_trust_settings_always(&certificate)
            .map_err(refused)
    }

    /// Returns once the user answered macOS' question.
    pub fn untrust(certificate: &[u8], name: &str) -> Result<(), Refusal> {
        let certificate = SecCertificate::from_der(certificate).map_err(refused)?;
        // SAFETY: the certificate outlives the call.
        let status = unsafe {
            SecTrustSettingsRemoveTrustSettings(
                certificate.as_concrete_TypeRef(),
                kSecTrustSettingsDomainUser,
            )
        };
        if status != errSecSuccess && status != errSecItemNotFound {
            return Err(refused(Error::from_code(status)));
        }
        // The keychain labels a certificate by its common name.
        match ItemSearchOptions::new()
            .class(ItemClass::certificate())
            .label(name)
            .delete()
        {
            Err(error) if error.code() != errSecItemNotFound => Err(refused(error)),
            _ => Ok(()),
        }
    }
}

#[cfg(target_os = "linux")]
mod system {
    use std::{
        ffi::{CString, c_char, c_int, c_uint, c_void},
        path::{Path, PathBuf},
        ptr::null_mut,
        sync::Mutex,
    };

    use libloading::{Library, Symbol};

    use super::Refusal;

    /// NSS's `CERTCertTrust`.
    #[repr(C)]
    #[derive(Default)]
    struct Trust {
        ssl: c_uint,
        email: c_uint,
        object_signing: c_uint,
    }

    /// NSS's `SECItem`.
    #[repr(C)]
    struct Item {
        kind: c_uint,
        data: *mut u8,
        len: c_uint,
    }

    /// Who reads a store, which decides what a trusted certificate is marked
    /// as there.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Reader {
        /// Takes a certificate trusted as itself and no authority (`P`).
        Chromium,
        /// Takes only one marked as an authority (`C`), also where it is
        /// the site's own. One that says it is none, as the app's, still
        /// vouches for no other: Firefox checks that.
        Firefox,
    }

    impl Reader {
        /// The NSS flags (`certdb.h`).
        fn flags(self) -> c_uint {
            const TERMINAL_RECORD: c_uint = 1 << 0;
            const TRUSTED: c_uint = 1 << 1;
            const VALID_CA: c_uint = 1 << 3;
            const TRUSTED_CA: c_uint = 1 << 4;
            match self {
                Self::Chromium => TERMINAL_RECORD | TRUSTED,
                Self::Firefox => VALID_CA | TRUSTED_CA,
            }
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    struct Store {
        dir: PathBuf,
        reader: Reader,
    }

    /// The folders browsers look in, and where the user set them.
    struct Places {
        home: PathBuf,
        data: PathBuf,
        config: PathBuf,
    }

    /// Chromium and the browsers made from it, as Snaps and Flatpaks.
    const CHROMIUM_SNAPS: [&str; 5] = ["chromium", "brave", "opera", "vivaldi", "microsoft-edge"];
    const CHROMIUM_FLATPAKS: [&str; 9] = [
        "org.chromium.Chromium",
        "com.google.Chrome",
        "com.google.ChromeDev",
        "com.brave.Browser",
        "com.microsoft.Edge",
        "com.microsoft.EdgeDev",
        "com.vivaldi.Vivaldi",
        "com.opera.Opera",
        "io.github.ungoogled_software.ungoogled_chromium",
    ];
    /// Where Firefox and the browsers made from it keep their profiles: in
    /// the home folder, and in the folder for settings.
    const FIREFOX_HOME: [&str; 5] = [
        ".mozilla/firefox",
        ".librewolf",
        ".zen",
        ".floorp",
        ".waterfox",
    ];
    const FIREFOX_CONFIG: [&str; 6] = [
        "mozilla/firefox",
        "librewolf/librewolf",
        "librewolf",
        "zen",
        "floorp",
        "waterfox",
    ];

    /// The folders in `dir`, or none.
    fn folders(dir: &Path) -> Vec<PathBuf> {
        let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        found.sort();
        found
    }

    impl Places {
        fn of_user() -> Option<Self> {
            let home = PathBuf::from(std::env::var_os("HOME").filter(|home| !home.is_empty())?);
            let set = |name: &str, usual: &str| {
                std::env::var_os(name)
                    .map(PathBuf::from)
                    .filter(|dir| dir.is_absolute())
                    .unwrap_or_else(|| home.join(usual))
            };
            Some(Self {
                data: set("XDG_DATA_HOME", ".local/share"),
                config: set("XDG_CONFIG_HOME", ".config"),
                home,
            })
        }

        /// The store of the Chromiums of the system: in `~/.pki/nssdb` if
        /// that is there, else in the user's data folder
        /// (`crypto/nss_util.cc`).
        fn own(&self) -> Store {
            Self::chromium(&self.home, &self.data)
        }

        fn chromium(home: &Path, data: &Path) -> Store {
            let old = home.join(".pki/nssdb");
            Store {
                dir: if old.is_dir() {
                    old
                } else {
                    data.join("pki/nssdb")
                },
                reader: Reader::Chromium,
            }
        }

        /// Every other store of a browser the user has.
        fn others(&self) -> Vec<Store> {
            let mut found = Vec::new();
            // A Snap's home folder is its own.
            for name in CHROMIUM_SNAPS {
                let home = self.home.join("snap").join(name).join("current");
                if home.is_dir() {
                    found.push(Self::chromium(&home, &home.join(".local/share")));
                }
            }
            // A Flatpak has the user's home folder, if it may, and a data
            // folder of its own.
            let flatpaks = self.home.join(".var/app");
            for name in CHROMIUM_FLATPAKS {
                let app = flatpaks.join(name);
                if app.is_dir() {
                    found.push(Store {
                        dir: app.join("data/pki/nssdb"),
                        reader: Reader::Chromium,
                    });
                }
            }
            let mut roots = Vec::new();
            let mut firefox = |home: &Path, config: &Path| {
                roots.extend(FIREFOX_HOME.map(|each| home.join(each)));
                roots.extend(FIREFOX_CONFIG.map(|each| config.join(each)));
            };
            firefox(&self.home, &self.config);
            for app in folders(&flatpaks) {
                firefox(&app, &app.join("config"));
            }
            for snap in folders(&self.home.join("snap")) {
                for home in ["common", "current"].map(|each| snap.join(each)) {
                    firefox(&home, &home.join(".config"));
                }
            }
            for root in roots {
                // `profiles.ini` also names the profiles kept elsewhere.
                let listed = std::fs::read_to_string(root.join("profiles.ini")).unwrap_or_default();
                let elsewhere = listed
                    .lines()
                    .filter_map(|line| line.strip_prefix("Path="))
                    .map(PathBuf::from)
                    .filter(|path| path.is_absolute());
                for dir in folders(&root).into_iter().chain(elsewhere) {
                    // Firefox makes the store at a profile's first start.
                    if dir.join("cert9.db").is_file() {
                        found.push(Store {
                            dir,
                            reader: Reader::Firefox,
                        });
                    }
                }
            }
            found
        }
    }

    /// One store, open through the system's NSS.
    struct Nss {
        library: Library,
        context: *mut c_void,
        reader: Reader,
    }

    /// NSS is set up for one store at a time.
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

    impl Nss {
        /// Opens `store`; with `make`, makes it if there is none.
        fn open(store: &Store, make: bool) -> Result<Option<Self>, String> {
            let dir = &store.dir;
            if !dir.join("cert9.db").is_file() {
                if !make {
                    return Ok(None);
                }
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(dir)
                    .map_err(|e| format!("{}: {e}", dir.display()))?;
            }
            // SAFETY: the system's library, which its browsers load too.
            let library = unsafe { Library::new("libnss3.so") }
                .map_err(|e| format!("this system has no NSS: {e}"))?;
            let config =
                CString::new(format!("sql:{}", dir.display())).map_err(|e| e.to_string())?;
            let empty = c"";
            // SAFETY: the signature is NSS's (`nss.h`), the strings outlive
            // the call, and there are no further parameters.
            let context = unsafe {
                let init: Symbol<
                    unsafe extern "C" fn(
                        *const c_char,
                        *const c_char,
                        *const c_char,
                        *const c_char,
                        *mut c_void,
                        u32,
                    ) -> *mut c_void,
                > = library
                    .get(b"NSS_InitContext\0")
                    .map_err(|e| e.to_string())?;
                init(
                    config.as_ptr(),
                    empty.as_ptr(),
                    empty.as_ptr(),
                    c"secmod.db".as_ptr(),
                    null_mut(),
                    0,
                )
            };
            let nss = Self {
                library,
                context,
                reader: store.reader,
            };
            if context.is_null() {
                return Err(nss.error("the certificate store cannot be opened"));
            }
            Ok(Some(nss))
        }

        fn error(&self, what: &str) -> String {
            // SAFETY: NSPR's `PORT_GetError`, which takes nothing.
            let code = unsafe {
                self.library
                    .get::<unsafe extern "C" fn() -> c_int>(b"PORT_GetError\0")
                    .map(|get| get())
            };
            format!("{what} (NSS error {})", code.unwrap_or_default())
        }

        /// Runs `with` on `certificate`, found in the store or only decoded,
        /// and says whether it is in the store.
        fn certificate<T>(
            &self,
            certificate: &[u8],
            with: impl FnOnce(&Self, *mut c_void, *mut c_void) -> Result<T, String>,
        ) -> Result<T, String> {
            // SAFETY: NSS's signatures (`cert.h`). The bytes outlive the
            // calls, which copy them, and the reference is given back.
            unsafe {
                let database: Symbol<unsafe extern "C" fn() -> *mut c_void> = self
                    .library
                    .get(b"CERT_GetDefaultCertDB\0")
                    .map_err(|e| e.to_string())?;
                let new: Symbol<
                    unsafe extern "C" fn(
                        *mut c_void,
                        *mut Item,
                        *const c_char,
                        c_int,
                        c_int,
                    ) -> *mut c_void,
                > = self
                    .library
                    .get(b"CERT_NewTempCertificate\0")
                    .map_err(|e| e.to_string())?;
                let destroy: Symbol<unsafe extern "C" fn(*mut c_void)> = self
                    .library
                    .get(b"CERT_DestroyCertificate\0")
                    .map_err(|e| e.to_string())?;
                let mut item = Item {
                    kind: 0,
                    data: certificate.as_ptr().cast_mut(),
                    len: certificate.len() as c_uint,
                };
                let database = database();
                // The one in the store, if it is there.
                let found = new(database, &mut item, std::ptr::null(), 0, 1);
                if found.is_null() {
                    return Err(self.error("not a certificate"));
                }
                let result = with(self, database, found);
                destroy(found);
                result
            }
        }

        fn is_trusted(&self, certificate: &[u8]) -> Result<bool, String> {
            self.certificate(certificate, |nss, _, found| {
                let mut trust = Trust::default();
                // SAFETY: NSS's signature (`cert.h`).
                let known = unsafe {
                    let get: Symbol<unsafe extern "C" fn(*const c_void, *mut Trust) -> c_int> = nss
                        .library
                        .get(b"CERT_GetCertTrust\0")
                        .map_err(|e| e.to_string())?;
                    get(found, &mut trust) == 0
                };
                let flags = nss.reader.flags();
                Ok(known && trust.ssl & flags == flags)
            })
        }

        fn add(&self, certificate: &[u8], name: &str) -> Result<(), String> {
            let name = CString::new(name).map_err(|e| e.to_string())?;
            self.certificate(certificate, |nss, database, found| {
                // SAFETY: NSS's signatures (`pk11pub.h`, `cert.h`); the slot
                // is given back.
                unsafe {
                    let slot: Symbol<unsafe extern "C" fn() -> *mut c_void> = nss
                        .library
                        .get(b"PK11_GetInternalKeySlot\0")
                        .map_err(|e| e.to_string())?;
                    let free: Symbol<unsafe extern "C" fn(*mut c_void)> = nss
                        .library
                        .get(b"PK11_FreeSlot\0")
                        .map_err(|e| e.to_string())?;
                    let unused: Symbol<unsafe extern "C" fn(*mut c_void) -> c_int> = nss
                        .library
                        .get(b"PK11_NeedUserInit\0")
                        .map_err(|e| e.to_string())?;
                    let set_password: Symbol<
                        unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int,
                    > = nss
                        .library
                        .get(b"PK11_InitPin\0")
                        .map_err(|e| e.to_string())?;
                    let locked: Symbol<unsafe extern "C" fn(*mut c_void) -> c_int> = nss
                        .library
                        .get(b"PK11_NeedLogin\0")
                        .map_err(|e| e.to_string())?;
                    let open: Symbol<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int> = nss
                        .library
                        .get(b"PK11_IsLoggedIn\0")
                        .map_err(|e| e.to_string())?;
                    let import: Symbol<
                        unsafe extern "C" fn(
                            *mut c_void,
                            *mut c_void,
                            std::ffi::c_ulong,
                            *const c_char,
                            c_int,
                        ) -> c_int,
                    > = nss
                        .library
                        .get(b"PK11_ImportCert\0")
                        .map_err(|e| e.to_string())?;
                    let change: Symbol<
                        unsafe extern "C" fn(*mut c_void, *mut c_void, *mut Trust) -> c_int,
                    > = nss
                        .library
                        .get(b"CERT_ChangeCertTrust\0")
                        .map_err(|e| e.to_string())?;
                    let slot = slot();
                    if slot.is_null() {
                        return Err(nss.error("the certificate store has no place for it"));
                    }
                    // A new store has no password, as Chromium's own.
                    if unused(slot) != 0 {
                        set_password(slot, std::ptr::null(), c"".as_ptr());
                    }
                    // Firefox' Primary Password: without it nothing can be
                    // marked as trusted there.
                    if locked(slot) != 0 && open(slot, null_mut()) == 0 {
                        free(slot);
                        return Err("the certificate store has a password".to_owned());
                    }
                    let imported = import(slot, found, 0, name.as_ptr(), 0) == 0;
                    let mut trust = Trust {
                        ssl: nss.reader.flags(),
                        ..Trust::default()
                    };
                    let changed = imported && change(database, found, &mut trust) == 0;
                    free(slot);
                    if !changed {
                        return Err(nss.error("the certificate store did not take it"));
                    }
                    Ok(())
                }
            })
        }

        fn remove(&self, certificate: &[u8]) -> Result<(), String> {
            if !self.is_trusted(certificate)? {
                return Ok(());
            }
            self.certificate(certificate, |nss, _, found| {
                // SAFETY: NSS's signature (`cert.h`).
                let removed = unsafe {
                    let delete: Symbol<unsafe extern "C" fn(*mut c_void) -> c_int> = nss
                        .library
                        .get(b"SEC_DeletePermCertificate\0")
                        .map_err(|e| e.to_string())?;
                    delete(found) == 0
                };
                if removed {
                    Ok(())
                } else {
                    Err(nss.error("the certificate store kept it"))
                }
            })
        }
    }

    impl Drop for Nss {
        fn drop(&mut self) {
            if self.context.is_null() {
                return;
            }
            // SAFETY: NSS's signature (`nss.h`); the context is open.
            unsafe {
                if let Ok(close) = self
                    .library
                    .get::<unsafe extern "C" fn(*mut c_void) -> c_int>(b"NSS_ShutdownContext\0")
                {
                    close(self.context);
                }
            }
        }
    }

    /// Whether the Chromiums of the system trust it, whose store is always
    /// there. The others are brought along ([`spread`]).
    pub fn trusted(certificate: &[u8]) -> bool {
        let _one = ONE_AT_A_TIME.lock().unwrap();
        let Some(places) = Places::of_user() else {
            return false;
        };
        match Nss::open(&places.own(), false) {
            Ok(Some(nss)) => nss.is_trusted(certificate).unwrap_or(false),
            _ => false,
        }
    }

    /// `name` is what the stores list it as.
    pub fn trust(certificate: &[u8], name: &str) -> Result<(), Refusal> {
        let added = {
            let _one = ONE_AT_A_TIME.lock().unwrap();
            let places = Places::of_user()
                .ok_or_else(|| Refusal::Failed("there is no home folder".to_owned()))?;
            put(&places.own(), certificate, name)
        };
        spread(certificate, name);
        added.map_err(Refusal::Failed)
    }

    /// Puts it in `store` unless it is there.
    fn put(store: &Store, certificate: &[u8], name: &str) -> Result<(), String> {
        match Nss::open(store, true)? {
            Some(nss) if nss.is_trusted(certificate)? => Ok(()),
            Some(nss) => nss.add(certificate, name),
            None => Err("there is no certificate store".to_owned()),
        }
    }

    /// Has every other browser the user has by now trust it too.
    pub fn spread(certificate: &[u8], name: &str) {
        let _one = ONE_AT_A_TIME.lock().unwrap();
        for store in Places::of_user().iter().flat_map(Places::others) {
            if let Err(error) = put(&store, certificate, name) {
                tracing::info!(%error, reader = ?store.reader, "a browser's store does not have the tabs' certificate");
            }
        }
    }

    pub fn untrust(certificate: &[u8], _name: &str) -> Result<(), Refusal> {
        let _one = ONE_AT_A_TIME.lock().unwrap();
        let Some(places) = Places::of_user() else {
            return Ok(());
        };
        let mut result = Ok(());
        for store in std::iter::once(places.own()).chain(places.others()) {
            let removed = Nss::open(&store, false).and_then(|nss| match nss {
                Some(nss) => nss.remove(certificate),
                None => Ok(()),
            });
            if let Err(error) = removed {
                result = Err(Refusal::Failed(error));
            }
        }
        result
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// A certificate for `*.dirac-test.localhost`, as the app makes them.
        fn certificate() -> Vec<u8> {
            dirac_host_server::https::Certificate::new(
                "dirac-test.localhost",
                dirac_host_server::https::now() + 1000,
                None,
            )
            .unwrap()
            .certificate
        }

        #[test]
        fn each_kind_of_store_takes_the_certificate_and_gives_it_up() {
            // SAFETY: the system's library, which its browsers load too.
            if unsafe { Library::new("libnss3.so") }.is_err() {
                eprintln!("skipped: this system has no NSS");
                return;
            }
            let _one = ONE_AT_A_TIME.lock().unwrap();
            let root = std::env::temp_dir().join(format!("dirac-nss-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let certificate = certificate();
            for reader in [Reader::Chromium, Reader::Firefox] {
                let dir = root.join(format!("{reader:?}"));
                let store = Store { dir, reader };
                let trusted = |store: &Store| {
                    Nss::open(store, false)
                        .unwrap()
                        .is_some_and(|nss| nss.is_trusted(&certificate).unwrap())
                };
                assert!(!trusted(&store));
                put(&store, &certificate, "Dirac test").unwrap();
                assert!(trusted(&store));
                put(&store, &certificate, "Dirac test").unwrap();
                let nss = Nss::open(&store, false).unwrap().unwrap();
                nss.remove(&certificate).unwrap();
                drop(nss);
                assert!(!trusted(&store));
            }
            std::fs::remove_dir_all(&root).unwrap();
        }

        #[test]
        fn every_browser_s_store_is_found() {
            let home = std::env::temp_dir().join(format!("dirac-stores-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&home);
            let places = Places {
                home: home.clone(),
                data: home.join(".local/share"),
                config: home.join(".config"),
            };
            assert_eq!(places.own().dir, home.join(".local/share/pki/nssdb"));
            assert_eq!(places.others(), []);

            let profiles = [
                ".mozilla/firefox/a.default",
                ".config/mozilla/firefox/b.default",
                "snap/firefox/common/.mozilla/firefox/c.default",
                ".var/app/org.mozilla.firefox/.mozilla/firefox/d.default",
                ".var/app/org.mozilla.firefox/config/mozilla/firefox/e.default",
                ".var/app/one.ablaze.floorp/.floorp/f.default",
                ".zen/g.default",
                "elsewhere/h",
            ];
            for profile in profiles {
                std::fs::create_dir_all(home.join(profile)).unwrap();
                std::fs::write(home.join(profile).join("cert9.db"), b"").unwrap();
            }
            // A profile that never ran, and what is no profile.
            std::fs::create_dir_all(home.join(".mozilla/firefox/new.default")).unwrap();
            std::fs::write(
                home.join(".mozilla/firefox/profiles.ini"),
                format!(
                    "[Profile0]\nIsRelative=1\nPath=a.default\n[Profile1]\nIsRelative=0\nPath={}\n",
                    home.join("elsewhere/h").display()
                ),
            )
            .unwrap();
            for dir in [
                "snap/chromium/current/.pki/nssdb",
                ".var/app/com.google.Chrome",
                ".var/app/org.example.Editor",
                ".pki/nssdb",
            ] {
                std::fs::create_dir_all(home.join(dir)).unwrap();
            }

            assert_eq!(places.own().dir, home.join(".pki/nssdb"));
            let mut wanted: Vec<_> = profiles
                .iter()
                .map(|profile| (home.join(profile), Reader::Firefox))
                .chain([
                    (
                        home.join("snap/chromium/current/.pki/nssdb"),
                        Reader::Chromium,
                    ),
                    (
                        home.join(".var/app/com.google.Chrome/data/pki/nssdb"),
                        Reader::Chromium,
                    ),
                ])
                .collect();
            let mut found: Vec<_> = places
                .others()
                .into_iter()
                .map(|store| (store.dir, store.reader))
                .collect();
            wanted.sort_by(|a, b| a.0.cmp(&b.0));
            found.sort_by(|a, b| a.0.cmp(&b.0));
            assert_eq!(found, wanted);
            std::fs::remove_dir_all(&home).unwrap();
        }
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
mod system {
    use super::Refusal;

    pub fn trusted(_certificate: &[u8]) -> bool {
        false
    }

    pub fn trust(_certificate: &[u8], _name: &str) -> Result<(), Refusal> {
        Err(Refusal::Failed("not on this system".to_owned()))
    }

    pub fn untrust(_certificate: &[u8], _name: &str) -> Result<(), Refusal> {
        Ok(())
    }
}
