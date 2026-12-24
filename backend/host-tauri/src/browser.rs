//! The desktop app in browser tabs: the app's own backend, with its
//! accounts, served to the browser of the person at this computer
//! (`dirac_host_server::tabs`), beside the app's window.
//!
//! Nothing listens until Open in Browser is used. That starts a listener on
//! loopback alone (127.0.0.1 and ::1), on a port the system picks the first
//! time and that is kept, so that tabs find the app again after it quits
//! and starts, or is updated; from then on the listener starts with the
//! app, until it is turned off, which signs every browser out. What it
//! keeps is in `browser/` in the app's data: the port, and the browsers'
//! sessions as hashes. A start of the app without that folder costs one
//! look for it.
//!
//! Tabs open over HTTP and go on over HTTPS where the system trusts the
//! certificate the app makes for them (`dirac_host_server::https`), which
//! lets a browser load more than six things at once. On Windows and macOS
//! the system asks the user first; so the first Open in Browser asks in the
//! app what that question will be for ([`Opened::Question`]), and a no, in
//! either place, is kept until the user asks for HTTPS in Settings.
//!
//! The certificate, its key (`keeper.rs`), the system's trust in it and the
//! user's answer belong to this installation of the app, not to a sign-in:
//! they are in `browser-certificate/` and stay through Sign Out Browser
//! Tabs, so that nobody is asked twice. What a sign-out does end is the
//! tabs' HTTPS name, which is in `browser/`: the next one is another name
//! that the same certificate covers. Uninstalling the app takes the
//! certificate along ([`remove_certificate`]).

use std::{
    collections::HashSet,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use dirac_host_server::{
    Server,
    app::{AppBridge, Caller, Command},
    https::{self, Certificate, Offer},
    serve_tabs,
    tabs::Tabs,
    web::Assets,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Listener, Manager, Runtime};

use crate::{
    HostState,
    keeper::{self, Found},
    trust::{self, Refusal},
};

/// The event the app's pages hear when the tabs' state changes.
pub const CHANGED_EVENT: &str = "browser-tabs-changed";

/// How often a start tries again for the kept port while another program
/// holds it: often at first, then now and then for as long as the app runs.
const RETRY_SOON: Duration = Duration::from_secs(5);
const RETRIES_SOON: u32 = 12;
const RETRY_LATER: Duration = Duration::from_secs(30);

/// The event the app's window hears when the browser is to be opened and
/// the user is to be asked about HTTPS first.
pub const QUESTION_EVENT: &str = "browser-tabs-https-question";

/// The event the app's window hears, with the reason, when Open in Browser in
/// the tray menu could not: nothing else there says so.
pub const FAILED_EVENT: &str = "browser-tabs-failed";

/// How long a certificate is good for. macOS takes none for longer than 825
/// days, the day before it was made included.
const CERTIFICATE_LIFE: u64 = if cfg!(target_os = "macos") {
    800 * DAY
} else {
    3650 * DAY
};
/// How long before its end a certificate is made anew.
const RENEW_WITHIN: u64 = 30 * DAY;
const DAY: u64 = 24 * 60 * 60;

/// Whether tabs go on over HTTPS.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Https {
    /// The system trusts the app's certificate.
    On,
    /// The user was not asked yet.
    Unasked,
    /// The user said no, to the app or to the system.
    Declined,
    /// It cannot be had, for now or on this system.
    #[default]
    Off,
    /// This installation of the app never asks for it
    /// ([`Options::no_tabs_certificate`](crate::Options)).
    Never,
}

/// What Open in Browser did.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Opened {
    Browser,
    /// Nothing yet: the user is asked about HTTPS first, and the answer
    /// goes to the next [`open`].
    Question,
}

/// The browser tabs' state, for Settings.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabsStatus {
    /// Open in Browser was used and the tabs were not turned off since: the
    /// listener starts with the app.
    pub enabled: bool,
    /// The kept port.
    pub port: Option<u16>,
    pub listening: bool,
    /// Why it does not listen while it should.
    pub problem: Option<String>,
    pub https: Https,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    port: u16,
}

/// What this installation has for HTTPS beside its key, in `https.json`.
#[derive(Clone, Serialize, Deserialize)]
struct Secured {
    /// What the certificate is for: the names under this one.
    site: String,
    /// The certificate (DER, as Base64); none before the system took one.
    certificate: Option<String>,
    /// When it ends (seconds since 1970).
    until: u64,
    declined: bool,
}

impl Secured {
    fn new() -> Self {
        Self {
            site: https::new_site(),
            certificate: None,
            until: 0,
            declined: false,
        }
    }

    fn certificate(&self) -> Option<Vec<u8>> {
        STANDARD.decode(self.certificate.as_ref()?).ok()
    }

    /// What the system's lists of certificates call it.
    fn label(&self) -> String {
        https::label(&self.site)
    }
}

struct Running {
    server: Arc<Server>,
    stop: tokio::sync::watch::Sender<bool>,
    port: u16,
}

pub(crate) struct Browser {
    /// What a sign-out deletes.
    dir: PathBuf,
    certificate: CertificateDir,
    no_certificate: bool,
    running: tokio::sync::Mutex<Option<Running>>,
    status: Mutex<BrowserTabsStatus>,
    /// The system being asked to trust the certificate, if it is now.
    asking: Asking,
    retry: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl Browser {
    /// `data` is the app's own folder.
    pub(crate) fn new(data: &Path, no_certificate: bool) -> Self {
        Self {
            dir: data.join("browser"),
            certificate: CertificateDir::new(data),
            no_certificate,
            running: tokio::sync::Mutex::new(None),
            status: Mutex::new(BrowserTabsStatus::default()),
            asking: Asking::default(),
            retry: Mutex::new(None),
        }
    }

    fn saved_file(&self) -> PathBuf {
        self.dir.join("browser.json")
    }

    fn saved(&self) -> Option<Saved> {
        let text = std::fs::read_to_string(self.saved_file()).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn save(&self, port: u16) -> Result<(), String> {
        let text = serde_json::to_string(&Saved { port }).unwrap_or_default();
        dirac_host_server::auth::write_private(&self.saved_file(), &text, false)
            .map_err(|e| format!("could not keep the browser tabs' port: {e}"))
    }

    /// The tabs' name for HTTPS, under what the certificate is for. Like
    /// the one for HTTP it lasts until the browsers are signed out, and
    /// only they know it: the certificate does not tell.
    fn https_name(&self, site: &str) -> Result<String, String> {
        let file = self.dir.join("https-name");
        if let Ok(name) = std::fs::read_to_string(&file)
            && let name = name.trim()
            && name
                .strip_suffix(site)
                .is_some_and(|label| label.ends_with('.'))
        {
            return Ok(name.to_owned());
        }
        let name = https::new_name(site);
        dirac_host_server::auth::write_private(&file, &name, false)
            .map_err(|e| format!("could not keep the tabs' name: {e}"))?;
        Ok(name)
    }
}

/// The system is asked to trust the certificate by one at a time: who comes
/// while its question is open waits for that answer, and nobody is asked
/// twice.
#[derive(Default)]
struct Asking(Mutex<Option<Asked>>);

#[derive(Clone)]
struct Asked {
    answer: tokio::sync::watch::Receiver<Option<Https>>,
    /// Who asked opens the browser once it is answered.
    opens: bool,
}

impl Asked {
    /// How it ended.
    async fn ended(mut self) -> Https {
        match self.answer.wait_for(Option::is_some).await {
            Ok(answer) => answer.unwrap_or_default(),
            Err(_) => Https::Off,
        }
    }
}

impl Asking {
    fn now(&self) -> Option<Asked> {
        self.0.lock().unwrap().clone()
    }

    /// Runs `ask`, or waits for the one that runs. Says how it ended, and
    /// whether the one waited for opens the browser.
    async fn once(&self, opens: bool, ask: impl Future<Output = Https>) -> (Https, bool) {
        /// Over, also when `ask` was dropped before its end.
        struct Over<'a>(&'a Asking);
        impl Drop for Over<'_> {
            fn drop(&mut self) {
                *self.0.0.lock().unwrap() = None;
            }
        }
        let answered = {
            let mut asked = self.0.lock().unwrap();
            match &*asked {
                Some(asked) => Err(asked.clone()),
                None => {
                    let (answered, answer) = tokio::sync::watch::channel(None);
                    *asked = Some(Asked { answer, opens });
                    Ok(answered)
                }
            }
        };
        match answered {
            Ok(answered) => {
                let over = Over(self);
                let https = ask.await;
                drop(over);
                answered.send_replace(Some(https));
                (https, false)
            }
            Err(asked) => {
                let opens = asked.opens;
                (asked.ended().await, opens)
            }
        }
    }
}

/// The folder of the certificate, which lasts as long as the installation.
struct CertificateDir(PathBuf);

impl CertificateDir {
    fn new(data: &Path) -> Self {
        Self(data.join("browser-certificate"))
    }

    fn file(&self) -> PathBuf {
        self.0.join("https.json")
    }

    fn read(&self) -> Option<Secured> {
        let text = std::fs::read_to_string(self.file()).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn save(&self, secured: &Secured) -> Result<(), String> {
        let text = serde_json::to_string(secured).unwrap_or_default();
        dirac_host_server::auth::write_private(&self.file(), &text, false)
            .map_err(|e| format!("could not keep the tabs' certificate: {e}"))
    }

    /// Where the certificate's key is when the system has no place for it.
    fn key(&self) -> PathBuf {
        self.0.join("https.key")
    }
}

/// Has the system forget the certificate of the browser tabs, and deletes it
/// and its key: for the uninstaller, `data` being the app's own folder.
/// Windows asks the user first; a no leaves a certificate nobody has the key
/// of any more.
pub fn remove_certificate(data: &Path) {
    let dir = CertificateDir::new(data);
    let Some(secured) = dir.read() else {
        return;
    };
    tauri::async_runtime::block_on(keeper::forget(&secured.site, &dir.key()));
    if let Some(certificate) = secured.certificate()
        && let Err(error) = trust::untrust(&certificate, &secured.label())
    {
        tracing::warn!(%error, "the browser tabs' certificate stays in the system's list");
    }
    if let Err(error) = std::fs::remove_dir_all(&dir.0) {
        tracing::warn!(%error, "the browser tabs' certificate is not deleted");
    }
}

/// Whether the system asks the user before it trusts a certificate. A debug
/// build can be told so, for the tests of what the app asks first.
fn system_asks() -> bool {
    #[cfg(debug_assertions)]
    if std::env::var_os("DIRAC_TEST_HTTPS_ASKS").is_some() {
        return true;
    }
    trust::ASKS
}

/// A debug build's stand-in for the system's question, for the tests of what
/// the app does while it is open: noted in a file, and open for as long as
/// another file is there.
#[cfg(debug_assertions)]
fn stand_in_question() {
    if std::env::var_os("DIRAC_TEST_HTTPS_ASKS").is_none() {
        return;
    }
    let Some(opened) = std::env::var_os("DIRAC_TEST_OPENED_URLS").map(PathBuf::from) else {
        return;
    };
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(opened.with_extension("asked"))
    {
        let _ = writeln!(file, "asked");
    }
    while opened.with_extension("question").exists() {
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// How long a system that asks nothing may take with its certificates.
const SYSTEM_PATIENCE: Duration = Duration::from_secs(10);

/// Runs what may wait for the user's answer to the system. A system that
/// asks nothing is waited for a while only, and never asked again by a run
/// of the app it did not answer: tabs then stay on HTTP, and open.
async fn blocking<T: Send + 'static>(what: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    static STUCK: AtomicBool = AtomicBool::new(false);
    if STUCK.load(Ordering::Relaxed) {
        return None;
    }
    let done = tauri::async_runtime::spawn_blocking(what);
    if trust::ASKS {
        return done.await.ok();
    }
    match tokio::time::timeout(SYSTEM_PATIENCE, done).await {
        Ok(done) => done.ok(),
        Err(_) => {
            tracing::error!("the system's certificate store does not answer");
            STUCK.store(true, Ordering::Relaxed);
            None
        }
    }
}

/// Has the browsers and profiles that came since trust the certificate too,
/// where each has a list of its own and none asks the user.
#[cfg(target_os = "linux")]
async fn spread<R: Runtime>(app: &AppHandle<R>) {
    let secured = app.state::<Browser>().certificate.read();
    if let Some(secured) = secured
        && !secured.declined
        && let Some(certificate) = secured.certificate()
    {
        blocking(move || trust::spread(&certificate, &secured.label())).await;
    }
}

/// Answers HTTPS if the system trusts the certificate there is, and says
/// how HTTPS stands. Changes nothing of the system's and asks nothing.
async fn offer(browser: &Browser, server: &Server) -> (Https, Found) {
    if browser.no_certificate {
        return (Https::Never, Found::Nothing);
    }
    let unasked = (Https::Unasked, Found::Nothing);
    let (Some(tabs), Some(secured)) = (server.tabs(), browser.certificate.read()) else {
        return unasked;
    };
    let refused = if secured.declined {
        (Https::Declined, Found::Nothing)
    } else {
        unasked
    };
    let now = https::now();
    let Some(certificate) = secured.certificate().filter(|_| secured.until > now) else {
        tabs.offer(None);
        return refused;
    };
    let checked = certificate.clone();
    if blocking(move || trust::trusted(&checked)).await != Some(true) {
        tabs.offer(None);
        return refused;
    }
    let key = match keeper::read(&secured.site, &browser.certificate.key()).await {
        Found::Key(key) => key,
        // Without its key a certificate is of no use: another is made.
        Found::Nothing => return refused,
        Found::Locked => return (Https::Off, Found::Locked),
    };
    let certificate = Certificate {
        certificate,
        key: key.into(),
    };
    if !answer_https(browser, tabs, &secured.site, &certificate) {
        return refused;
    }
    // Near its end, the user is asked for the next one, once.
    let asks = secured.until < now + RENEW_WITHIN && !secured.declined;
    let https = if asks { Https::Unasked } else { Https::On };
    (https, Found::Nothing)
}

/// Answers HTTPS with `certificate`, which the system trusts.
fn answer_https(browser: &Browser, tabs: &Tabs, site: &str, certificate: &Certificate) -> bool {
    let offered = browser
        .https_name(site)
        .and_then(|name| Offer::new(name, certificate));
    match offered {
        Ok(offered) => {
            tabs.offer(Some(offered));
            true
        }
        Err(error) => {
            tracing::error!(%error, "the tabs' certificate cannot be used");
            false
        }
    }
}

/// Has the system trust a certificate for the tabs, the one there is or a
/// new one, and answers HTTPS with it. On Windows and macOS this waits for
/// the user's answer to the system.
async fn secure(browser: &Browser, server: &Server) -> Https {
    if browser.no_certificate {
        return Https::Never;
    }
    let now = https::now();
    let mut secured = browser.certificate.read().unwrap_or_else(Secured::new);
    let key_file = browser.certificate.key();
    let key = match keeper::read(&secured.site, &key_file).await {
        Found::Key(key) => Some(key),
        Found::Nothing => None,
        Found::Locked if secured.certificate.is_some() => return Https::Off,
        Found::Locked => None,
    };
    let made = match (&key, secured.certificate()) {
        (Some(key), Some(certificate)) if secured.until > now + RENEW_WITHIN => Ok(Certificate {
            certificate,
            key: key.clone().into(),
        }),
        // Its names stay, and with them every browser's session.
        _ => Certificate::new(&secured.site, now + CERTIFICATE_LIFE, key.as_deref()),
    };
    let certificate = match made {
        Ok(certificate) => certificate,
        Err(error) => {
            tracing::error!(%error, "no certificate could be made for the browser tabs");
            return Https::Off;
        }
    };
    if key.is_none()
        && let Err(error) = keeper::keep(&secured.site, &certificate.key, &key_file).await
    {
        tracing::error!(%error, "the browser tabs stay on HTTP");
        return Https::Off;
    }
    let (der, label) = (certificate.certificate.clone(), secured.label());
    let answer = blocking(move || {
        if trust::trusted(&der) {
            return Ok(false);
        }
        #[cfg(debug_assertions)]
        stand_in_question();
        trust::trust(&der, &label).map(|()| true)
    })
    .await
    .unwrap_or_else(|| Err(Refusal::Failed("the question was cut short".to_owned())));
    secured.declined = answer == Err(Refusal::Declined);
    if answer.is_ok() {
        if secured.certificate().as_ref() != Some(&certificate.certificate) {
            secured.until = now + CERTIFICATE_LIFE;
        }
        secured.certificate = Some(STANDARD.encode(&certificate.certificate));
    }
    if let Err(error) = browser.certificate.save(&secured) {
        tracing::error!(%error, "the browser tabs stay on HTTP");
        return Https::Off;
    }
    match answer {
        // Its answer is taken as it is: what the system's list shows may be
        // a moment behind it.
        Ok(new) => {
            let Some(tabs) = server.tabs() else {
                return Https::Off;
            };
            if !answer_https(browser, tabs, &secured.site, &certificate) {
                return Https::Off;
            }
            if new && system_asks() {
                tabs.just_trusted();
            }
            Https::On
        }
        Err(error) => {
            tracing::info!(%error, "the system does not trust the browser tabs' certificate");
            match offer(browser, server).await.0 {
                Https::Unasked => Https::Off,
                known => known,
            }
        }
    }
}

/// Notes that the user does not want to be asked by the system.
fn decline(browser: &Browser) {
    let mut secured = browser.certificate.read().unwrap_or_else(Secured::new);
    secured.declined = true;
    if let Err(error) = browser.certificate.save(&secured) {
        tracing::error!(%error, "the answer about HTTPS is not kept");
    }
}

/// Safari asks the system for the tabs' name, and macOS knows no name under
/// `.localhost` before macOS 26. The browsers that know them by themselves
/// open the tabs on any.
#[cfg(target_os = "macos")]
mod safari {
    use std::net::ToSocketAddrs;

    use core_foundation::{
        base::TCFType,
        bundle::CFBundle,
        error::CFErrorRef,
        string::CFString,
        url::{CFURL, CFURLCreateWithString, CFURLRef},
    };

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSCopyDefaultApplicationURLForURL(
            url: CFURLRef,
            roles: u32,
            error: *mut CFErrorRef,
        ) -> CFURLRef;
    }
    const ROLES_ALL: u32 = u32::MAX;

    /// The bundle identifier of the browser that opens web addresses.
    fn default_browser() -> Option<String> {
        let web = CFString::from_static_string("http://localhost/");
        // SAFETY: what each call is given lives through it, and what each
        // returns is ours to release, if it is not null.
        let app = unsafe {
            let web = CFURLCreateWithString(
                std::ptr::null(),
                web.as_concrete_TypeRef(),
                std::ptr::null(),
            );
            if web.is_null() {
                return None;
            }
            let web = CFURL::wrap_under_create_rule(web);
            let app = LSCopyDefaultApplicationURLForURL(
                web.as_concrete_TypeRef(),
                ROLES_ALL,
                std::ptr::null_mut(),
            );
            if app.is_null() {
                return None;
            }
            CFURL::wrap_under_create_rule(app)
        };
        let bundle = CFBundle::new(app)?;
        let info = bundle.info_dictionary();
        let identifier = info.find(CFString::from_static_string("CFBundleIdentifier"))?;
        Some(identifier.downcast::<CFString>()?.to_string())
    }

    /// Whether Safari is what would open the tabs and cannot find them.
    pub(super) fn is_lost() -> bool {
        ("dirac.localhost", 80).to_socket_addrs().is_err()
            && default_browser().is_some_and(|browser| browser.starts_with("com.apple.Safari"))
    }

    #[test]
    fn the_default_browser_is_found() {
        let browser = default_browser().expect("no default browser");
        assert!(browser.contains('.'), "not a bundle identifier");
    }
}

/// Why the default browser could not open the tabs, if it could not.
async fn lost_browser() -> Option<String> {
    #[cfg(target_os = "macos")]
    if tauri::async_runtime::spawn_blocking(safari::is_lost)
        .await
        .unwrap_or(false)
    {
        return Some(
            "Safari can open Dirac only on macOS 26 or later. To use Dirac in browser tabs on this Mac, choose another default web browser in System Settings, such as Chrome or Firefox."
                .to_owned(),
        );
    }
    None
}

/// The app's web client, as its window loads it, for the tabs: only files
/// that are part of it (Tauri's own lookup answers any other path with the
/// app's page).
fn assets<R: Runtime>(app: &AppHandle<R>) -> Assets {
    let resolver = app.asset_resolver();
    let known: HashSet<String> = resolver
        .iter()
        .map(|(key, _)| key.trim_start_matches('/').to_owned())
        .collect();
    Arc::new(move |path: &str| {
        // Without bundled assets (a development build), the lookup reads
        // the built web client's folder and has no such stand-in.
        if !known.is_empty() && !known.contains(path) {
            return None;
        }
        resolver.get(path.to_owned()).map(|asset| asset.bytes)
    })
}

fn set_status<R: Runtime>(app: &AppHandle<R>, change: impl FnOnce(&mut BrowserTabsStatus)) {
    let browser = app.state::<Browser>();
    let status = {
        let mut status = browser.status.lock().unwrap();
        change(&mut status);
        status.clone()
    };
    let _ = app.emit(CHANGED_EVENT, status);
}

/// The tabs' state now.
pub fn status<R: Runtime>(app: &AppHandle<R>) -> BrowserTabsStatus {
    let browser = app.state::<Browser>();
    let mut status = browser.status.lock().unwrap().clone();
    if !status.enabled
        && let Some(saved) = browser.saved()
    {
        status.enabled = true;
        status.port = Some(saved.port);
    }
    status
}

/// How many ports the system picks are tried for one that is free on both of
/// loopback's addresses.
const PICKS: u32 = 16;

/// Whether binding an IPv6 address failed because this machine has no IPv6,
/// where no program can listen on it.
fn without_ipv6(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    let unknown = [libc::EAFNOSUPPORT, libc::EPROTONOSUPPORT];
    // WSAEAFNOSUPPORT, WSAEPROTONOSUPPORT.
    #[cfg(windows)]
    let unknown = [10047, 10043];
    error.kind() == ErrorKind::AddrNotAvailable
        || error
            .raw_os_error()
            .is_some_and(|code| unknown.contains(&code))
}

/// Whether a program answers on `port` of ::1. One of this machine does at
/// once, or not at all.
async fn answered_on_v6(port: u16) -> bool {
    let asked = tokio::net::TcpStream::connect(("::1", port));
    let asked = tokio::time::timeout(Duration::from_secs(1), asked).await;
    asked.is_ok_and(|connected| connected.is_ok())
}

/// Listens on `port` of 127.0.0.1 (0: one the system picks) and, with `v6`,
/// on the same port of ::1, which browsers try first: on both, or, on a
/// machine without IPv6 or where a firewall or a sandbox gives the app no
/// port of ::1 at all, on the first alone. A port that is free on one of
/// them only counts as taken.
async fn both<T>(
    port: u16,
    v6: impl AsyncFn(u16) -> std::io::Result<T>,
) -> std::io::Result<(tokio::net::TcpListener, Option<T>)> {
    let mut picks = PICKS;
    loop {
        let v4 = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
        let bound = v4.local_addr()?.port();
        match v6(bound).await {
            Ok(v6) => return Ok((v4, Some(v6))),
            Err(error) if without_ipv6(&error) => {
                tracing::info!(%error, port = bound, "the browser tabs listen on 127.0.0.1 alone");
                return Ok((v4, None));
            }
            // This port may be another program's all the same: Windows says
            // so of one that is held for its holder alone.
            Err(error)
                if error.kind() == ErrorKind::PermissionDenied
                    && v6(0)
                        .await
                        .is_err_and(|any| any.kind() == ErrorKind::PermissionDenied)
                    && !answered_on_v6(bound).await =>
            {
                tracing::warn!(%error, port = bound, "the app may not listen on ::1: the browser tabs listen on 127.0.0.1 alone");
                return Ok((v4, None));
            }
            Err(error) => {
                tracing::warn!(%error, port = bound, "the port is not free on ::1");
                picks -= 1;
                if port != 0 || picks == 0 {
                    return Err(std::io::Error::new(ErrorKind::AddrInUse, error));
                }
            }
        }
    }
}

/// Listens on `port` of loopback (0: one the system picks).
async fn listen<R: Runtime>(app: &AppHandle<R>, dir: &Path, port: u16) -> std::io::Result<Running> {
    let (v4, v6) = both(port, async |port| {
        tokio::net::TcpListener::bind(("::1", port)).await
    })
    .await?;
    let port = v4.local_addr()?.port();
    let state = app.state::<HostState>();
    let backend = state
        .backend()
        .await
        .map_err(|e| std::io::Error::other(format!("the backend did not start: {e}")))?;
    let server = Server::for_tabs_of(
        backend,
        state.host.clone(),
        dir,
        port,
        assets(app),
        tab_bridge(app),
    )
    .map_err(std::io::Error::other)?;
    #[cfg(target_os = "linux")]
    if let Some(tabs) = server.tabs() {
        let app = app.clone();
        tabs.before_asking(Box::new(move || {
            let app = app.clone();
            Box::pin(async move { spread(&app).await })
        }));
    }
    let (stop, stopped) = tokio::sync::watch::channel(false);
    for listener in std::iter::once(v4).chain(v6) {
        let mut stopped = stopped.clone();
        let server = server.clone();
        tauri::async_runtime::spawn(async move {
            let until = async move {
                let _ = stopped.wait_for(|stop| *stop).await;
            };
            if let Err(error) = serve_tabs(server, listener, until).await {
                tracing::error!(%error, "the browser tabs' listener stopped");
            }
        });
    }
    tracing::info!(port, "the browser tabs are listening on loopback");
    Ok(Running { server, stop, port })
}

/// Starts the listener if it is not running: on the kept port, or the
/// first time on one the system picks, which is kept. With `move_if_taken`,
/// a kept port another program holds is given up for a new one.
async fn start<R: Runtime>(app: &AppHandle<R>, move_if_taken: bool) -> Result<Arc<Server>, String> {
    let browser = app.state::<Browser>();
    let mut running = browser.running.lock().await;
    if let Some(running) = &*running {
        return Ok(running.server.clone());
    }
    let kept = browser.saved().map(|saved| saved.port);
    let listened = match listen(app, &browser.dir, kept.unwrap_or(0)).await {
        Err(error) if error.kind() == ErrorKind::AddrInUse && move_if_taken => {
            tracing::warn!(
                port = kept,
                "another program holds the browser tabs' port: moving"
            );
            listen(app, &browser.dir, 0).await
        }
        other => other,
    };
    let started = match listened {
        Ok(started) => started,
        Err(error) => {
            let problem = match (error.kind(), kept) {
                (ErrorKind::AddrInUse, Some(port)) => format!(
                    "Another program is using port {port}. Dirac keeps trying; Open in Browser moves to a free port."
                ),
                _ => format!("Dirac could not listen for browser tabs: {error}"),
            };
            set_status(app, |status| {
                status.enabled = kept.is_some();
                status.port = kept;
                status.listening = false;
                status.problem = Some(problem.clone());
            });
            return Err(problem);
        }
    };
    browser.save(started.port)?;
    let port = started.port;
    let server = started.server.clone();
    *running = Some(started);
    drop(running);
    let (https, key) = offer(&browser, &server).await;
    set_status(app, |status| {
        *status = BrowserTabsStatus {
            enabled: true,
            port: Some(port),
            listening: true,
            problem: None,
            https,
        };
    });
    if key == Found::Locked {
        offer_once_unlocked(app, &server);
    }
    Ok(server)
}

/// Tabs over HTTPS find the app again only once its key can be read: the
/// system's store may open after the app, as the user's keyring does.
fn offer_once_unlocked<R: Runtime>(app: &AppHandle<R>, server: &Arc<Server>) {
    let (app, server) = (app.clone(), Arc::downgrade(server));
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(RETRY_SOON).await;
            let Some(server) = server.upgrade() else {
                return;
            };
            let (https, key) = offer(&app.state::<Browser>(), &server).await;
            if key != Found::Locked {
                set_status(&app, |status| status.https = https);
                return;
            }
        }
    });
}

/// At the app's start: listens again if the tabs were used and not turned
/// off. One look for a file otherwise.
pub(crate) fn resume<R: Runtime>(app: &AppHandle<R>) {
    let browser = app.state::<Browser>();
    if !browser.saved_file().exists() {
        return;
    }
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let mut tries = 0u32;
        while start(&handle, false).await.is_err() {
            tries += 1;
            tokio::time::sleep(if tries < RETRIES_SOON {
                RETRY_SOON
            } else {
                RETRY_LATER
            })
            .await;
            if !handle.state::<Browser>().saved_file().exists() {
                break;
            }
        }
    });
    *browser.retry.lock().unwrap() = Some(task);
}

/// How HTTPS stands before the browser opens. Where the system asks
/// nothing, the certificate is made and trusted here.
async fn settle_https<R: Runtime>(app: &AppHandle<R>, server: &Server) -> Https {
    let browser = app.state::<Browser>();
    let https = match offer(&browser, server).await.0 {
        Https::Unasked if !system_asks() => {
            let secured = browser.asking.once(false, secure(&browser, server));
            secured.await.0
        }
        known => known,
    };
    set_status(app, |status| status.https = https);
    https
}

/// Use HTTPS, in Settings: has the system trust the tabs' certificate,
/// whatever was answered before.
pub async fn use_https<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let server = start(app, true).await?;
    let browser = app.state::<Browser>();
    let secured = browser.asking.once(false, secure(&browser, &server));
    let https = secured.await.0;
    set_status(app, |status| status.https = https);
    match https {
        Https::On => Ok(()),
        Https::Declined => Err("The certificate was not accepted.".to_owned()),
        _ => Err("This system did not take Dirac's certificate.".to_owned()),
    }
}

/// Open in Browser: listens if it does not yet, and opens the default
/// browser on an address with a one-time token, which lets that browser in.
/// Where the system would ask the user about the tabs' certificate and
/// nobody was asked yet, it asks the window to ask first and opens nothing;
/// the `answer` then comes with the next call. While the system's own
/// question is open it only waits for that answer: what asked opens the
/// browser, once.
pub async fn open<R: Runtime>(app: &AppHandle<R>, answer: Option<bool>) -> Result<Opened, String> {
    if let Some(asked) = app.state::<Browser>().asking.now() {
        let opens = asked.opens;
        let https = asked.ended().await;
        if opens {
            return Ok(Opened::Browser);
        }
        set_status(app, |status| status.https = https);
    }
    if let Some(problem) = lost_browser().await {
        return Err(problem);
    }
    // The first time of all, nothing listens before the answer.
    let may_ask = system_asks() && !app.state::<Browser>().no_certificate;
    if answer.is_none() && may_ask && app.state::<Browser>().certificate.read().is_none() {
        let _ = app.emit(QUESTION_EVENT, ());
        return Ok(Opened::Question);
    }
    let server = start(app, true).await?;
    if let Some(task) = app.state::<Browser>().retry.lock().unwrap().take() {
        task.abort();
    }
    if settle_https(app, &server).await == Https::Unasked {
        let browser = app.state::<Browser>();
        let https = match answer {
            None => {
                let _ = app.emit(QUESTION_EVENT, ());
                return Ok(Opened::Question);
            }
            Some(true) => {
                let secured = browser.asking.once(true, secure(&browser, &server));
                let (https, opened) = secured.await;
                if opened {
                    return Ok(Opened::Browser);
                }
                https
            }
            Some(false) => {
                decline(&browser);
                offer(&browser, &server).await.0
            }
        };
        set_status(app, |status| status.https = https);
    }
    let tabs = server
        .tabs()
        .ok_or_else(|| "not the app's tabs".to_owned())?;
    let address = tabs.opening_address(&tabs.mint());
    // The desktop suite has no browser to open: a debug build writes the
    // address where the suite reads it, instead.
    #[cfg(debug_assertions)]
    if let Some(file) = std::env::var_os("DIRAC_TEST_OPENED_URLS") {
        use std::io::Write;
        return std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .and_then(|mut file| writeln!(file, "{address}"))
            .map(|()| Opened::Browser)
            .map_err(|e| format!("could not note the address: {e}"));
    }
    open_address(app, &address)
        .map(|()| Opened::Browser)
        .map_err(|e| format!("could not open the browser: {e}"))
}

/// Opens an opening address in the default browser.
#[cfg(not(target_os = "macos"))]
fn open_address<R: Runtime>(app: &AppHandle<R>, address: &str) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(address, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Opens an opening address in the default browser: the app asks the system
/// itself, with no other program in between that is given the address.
#[cfg(target_os = "macos")]
fn open_address<R: Runtime>(_app: &AppHandle<R>, address: &str) -> Result<(), String> {
    use core_foundation::{
        base::TCFType,
        string::CFString,
        url::{CFURL, CFURLCreateWithString, CFURLRef},
    };

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSOpenCFURLRef(url: CFURLRef, launched: *mut CFURLRef) -> i32;
    }

    let address = CFString::new(address);
    // SAFETY: what each call is given lives through it, and the address made
    // is ours to release, if it is not null.
    let status = unsafe {
        let url = CFURLCreateWithString(
            std::ptr::null(),
            address.as_concrete_TypeRef(),
            std::ptr::null(),
        );
        if url.is_null() {
            return Err("not an address".to_owned());
        }
        let url = CFURL::wrap_under_create_rule(url);
        LSOpenCFURLRef(url.as_concrete_TypeRef(), std::ptr::null_mut())
    };
    match status {
        0 => Ok(()),
        status => Err(format!("the system refused ({status})")),
    }
}

/// Turns the browser tabs on (listening, without opening a browser) or off:
/// off stops listening and forgets every browser's session and the tabs'
/// names, so that each must be let in again by Open in Browser. The
/// certificate stays, for the tabs opened next.
pub async fn set_enabled<R: Runtime>(app: &AppHandle<R>, enabled: bool) -> Result<(), String> {
    if enabled {
        return start(app, true).await.map(|_| ());
    }
    let browser = app.state::<Browser>();
    if let Some(task) = browser.retry.lock().unwrap().take() {
        task.abort();
    }
    let mut running = browser.running.lock().await;
    if let Some(running) = running.take() {
        running.server.auth.sign_out_all();
        running.stop.send_replace(true);
    }
    match std::fs::remove_dir_all(&browser.dir) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(format!("could not forget the browsers: {error}")),
    }
    drop(running);
    set_status(app, |status| *status = BrowserTabsStatus::default());
    tracing::info!("the browser tabs were turned off");
    Ok(())
}

/// The app's commands and notices for its browser tabs, which every part of
/// the app adds to (`dirac_host_server::app`): a tab asks the app what its
/// window asks, and hears what the window hears.
pub struct TabBridge(Arc<AppBridge>);

impl Default for TabBridge {
    fn default() -> Self {
        Self(Arc::new(AppBridge::default()))
    }
}

/// The bridge of `app`'s tabs.
pub fn tab_bridge<R: Runtime>(app: &AppHandle<R>) -> Arc<AppBridge> {
    app.state::<TabBridge>().0.clone()
}

/// Answers the tabs' `name` with `run`, given the app and the command's
/// arguments, as the window's command of that name is answered.
pub fn tab_command<R, F, Fut>(app: &AppHandle<R>, name: &str, run: F)
where
    R: Runtime,
    F: Fn(AppHandle<R>, serde_json::Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<serde_json::Value, String>> + Send + 'static,
{
    tab_command_of(app, name, move |app, _, arguments| run(app, arguments));
}

/// As [`tab_command`], for a command that answers each browser for itself,
/// as the window's is answered for the window alone: `run` is also given
/// the browser's session with the app.
pub fn tab_command_of<R, F, Fut>(app: &AppHandle<R>, name: &str, run: F)
where
    R: Runtime,
    F: Fn(AppHandle<R>, String, serde_json::Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<serde_json::Value, String>> + Send + 'static,
{
    let handle = app.clone();
    let command: Command = Arc::new(move |caller: Caller, arguments| {
        Box::pin(run(handle.clone(), caller.session, arguments))
    });
    tab_bridge(app).command(name, command);
}

/// The app's events that its tabs hear too, as the window does.
pub const TAB_EVENTS: &[&str] = &[
    crate::PAGE_STORAGE_CHANGED,
    "desktop-settings-changed",
    "updates-changed",
    "update-installing",
    "browser-tabs-changed",
];

/// Has the tabs hear the app's events (`TAB_EVENTS`), and answers them what
/// the page keeps between starts, as the window has it.
pub fn bridge<R: Runtime>(app: &AppHandle<R>) {
    app.manage(TabBridge::default());
    let bridge = tab_bridge(app);
    for event in TAB_EVENTS {
        let bridge = bridge.clone();
        app.listen_any(*event, move |heard| {
            let payload = serde_json::from_str(heard.payload()).unwrap_or(serde_json::Value::Null);
            bridge.notice(event, payload);
        });
    }
    tab_command(
        app,
        "plugin:dirac-host-tauri|page_storage_load",
        |app, _| async move {
            let state = app.state::<HostState>();
            let loaded = crate::load_page_storage(&state).await?;
            serde_json::to_value(loaded).map_err(|e| e.to_string())
        },
    );
    tab_command(
        app,
        "plugin:dirac-host-tauri|page_storage_write",
        |app, arguments| async move {
            #[derive(Deserialize)]
            struct Write {
                clear: bool,
                changes: Vec<dirac_core::page_storage::Change>,
                from: Option<String>,
            }
            let write: Write = serde_json::from_value(arguments).map_err(|e| e.to_string())?;
            let state = app.state::<HostState>();
            crate::write_page_storage(&app, &state, write.clear, write.changes, write.from).await?;
            Ok(serde_json::Value::Null)
        },
    );
    tab_command_of(
        app,
        "plugin:dirac-host-tauri|show_developer_tools",
        |app, session, arguments| async move {
            let account: Option<String> =
                serde_json::from_value(arguments.get("account").cloned().unwrap_or_default())
                    .map_err(|e| e.to_string())?;
            app.state::<HostState>()
                .show_developer_tools_in_tab(&session, account);
            Ok(serde_json::Value::Null)
        },
    );
    tab_command_of(
        app,
        "plugin:dirac-host-tauri|copy_access_token",
        |app, session, arguments| async move {
            let account: String =
                serde_json::from_value(arguments.get("account").cloned().unwrap_or_default())
                    .map_err(|e| e.to_string())?;
            let state = app.state::<HostState>();
            let backend = state.backend().await?;
            state.may_copy_access_token_in_tab(&session, &account)?;
            crate::copy_token(&app, &backend, &account)?;
            Ok(serde_json::Value::Null)
        },
    );
    tab_command(
        app,
        "plugin:dirac-host-tauri|store_encryption",
        |app, _| async move {
            serde_json::to_value(app.state::<HostState>().process.encryption())
                .map_err(|e| e.to_string())
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The tabs listen on both of loopback's addresses or, where there is
    /// no IPv6, on the one there is; never on one while the other is not
    /// free.
    #[tokio::test]
    async fn the_tabs_have_their_port_on_both_loopback_addresses() {
        let refused = |kind: ErrorKind| async move |_: u16| Err::<(), _>(kind.into());
        // The kept port: the browser moves to another only when asked to.
        let kept = both(0, async |_| Ok(())).await.unwrap().0;
        let port = kept.local_addr().unwrap().port();
        drop(kept);
        for kind in [ErrorKind::AddrInUse, ErrorKind::PermissionDenied] {
            // Refused this port alone, not any the system picks.
            let one = async |port| if port == 0 { Ok(()) } else { Err(kind.into()) };
            let error = both(port, one).await.unwrap_err();
            assert_eq!(error.kind(), ErrorKind::AddrInUse, "{kind}");
        }
        // Refused every port of ::1, as by a firewall or a sandbox: the
        // tabs have the other address, on the kept port and on a new one.
        for port in [port, 0] {
            let (v4, v6) = both(port, refused(ErrorKind::PermissionDenied))
                .await
                .unwrap();
            assert!(v6.is_none());
            assert!(port == 0 || v4.local_addr().unwrap().port() == port);
        }
        // One the system picks: the next, until one is free on both.
        let mut left = std::cell::Cell::new(3);
        let (v4, v6) = both(0, async |port| {
            left.set(left.get() - 1);
            if left.get() > 0 {
                return Err(ErrorKind::AddrInUse.into());
            }
            Ok(port)
        })
        .await
        .unwrap();
        assert_eq!(*left.get_mut(), 0);
        assert_eq!(v6, Some(v4.local_addr().unwrap().port()));
        assert!(both(0, refused(ErrorKind::AddrInUse)).await.is_err());
        // No IPv6.
        let (_, v6) = both(0, refused(ErrorKind::AddrNotAvailable)).await.unwrap();
        assert!(v6.is_none());

        // The same with the system's own answers.
        let bind = async |port| tokio::net::TcpListener::bind(("::1", port)).await;
        let Ok(held) = bind(0).await else {
            let (_, v6) = both(0, bind).await.unwrap();
            assert!(v6.is_none());
            return;
        };
        let port = held.local_addr().unwrap().port();
        let error = both(port, bind).await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::AddrInUse);
        // Refused every port, but a program answers on this one.
        let error = both(port, refused(ErrorKind::PermissionDenied)).await;
        assert_eq!(error.unwrap_err().kind(), ErrorKind::AddrInUse);
        let (v4, v6) = both(0, bind).await.unwrap();
        assert_eq!(
            v6.unwrap().local_addr().unwrap().port(),
            v4.local_addr().unwrap().port()
        );
    }

    #[tokio::test]
    async fn the_system_is_asked_by_one_at_a_time() {
        let asking = Arc::new(Asking::default());
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (answer, question) = tokio::sync::watch::channel(false);
        let ask = || {
            let (asked, mut question) = (asked.clone(), question.clone());
            async move {
                asked.fetch_add(1, Ordering::Relaxed);
                let _ = question.wait_for(|answered| *answered).await;
                Https::On
            }
        };
        let first = tokio::spawn({
            let (asking, ask) = (asking.clone(), ask());
            async move { asking.once(true, ask).await }
        });
        while asking.now().is_none() {
            tokio::task::yield_now().await;
        }
        // Others while the question is open: none asks, all wait.
        let second = tokio::spawn({
            let (asking, ask) = (asking.clone(), ask());
            async move { asking.once(false, ask).await }
        });
        let third = tokio::spawn(asking.now().unwrap().ended());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!second.is_finished() && !third.is_finished());
        answer.send_replace(true);
        assert_eq!(first.await.unwrap(), (Https::On, false));
        assert_eq!(second.await.unwrap(), (Https::On, true));
        assert_eq!(third.await.unwrap(), Https::On);
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        // Answered: the next one asks again, and one cut short blocks none.
        assert_eq!(asking.once(false, ask()).await, (Https::On, false));
        let cut = asking.once(true, std::future::pending());
        let _ = tokio::time::timeout(Duration::from_millis(10), cut).await;
        assert!(asking.now().is_none());
    }

    #[test]
    fn a_sign_out_ends_the_tabs_name_and_not_the_certificate() {
        let data = std::env::temp_dir().join(format!("dirac-browser-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        let browser = Browser::new(&data, false);
        let mut secured = Secured::new();
        secured.declined = true;
        browser.certificate.save(&secured).unwrap();
        let name = browser.https_name(&secured.site).unwrap();
        assert!(name.ends_with(&format!(".{}", secured.site)));
        assert_eq!(browser.https_name(&secured.site).unwrap(), name);

        std::fs::remove_dir_all(&browser.dir).unwrap();
        let kept = browser.certificate.read().unwrap();
        assert!(kept.site == secured.site && kept.declined);
        let next = browser.https_name(&kept.site).unwrap();
        assert!(next != name && next.ends_with(&format!(".{}", secured.site)));
        // One for another certificate is of no use.
        assert!(
            browser
                .https_name("dirac-other.localhost")
                .unwrap()
                .ends_with(".dirac-other.localhost")
        );
        std::fs::remove_dir_all(&data).unwrap();
    }
}
