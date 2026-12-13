//! The desktop app's own system notifications on Windows: the toast output
//! of the backend's notifier (`dirac_host_tauri::notifier`), which works as
//! the Linux and the Mac app's do (`linux_notifications`,
//! `mac_notifications`): the page names the event, the notifier decides, and
//! this side writes the text, with the picture the page gives. WebView2
//! would show the page's own notifications on a card of its own that names
//! the page's address and is not in the notification center.
//!
//! Windows takes toasts from an app it knows by an ID, with the name and the
//! icon it shows for it: both are written to the user's registry at every
//! start ([`register`]), which works with and without an installer. The app
//! from the Store has both from its package ([`store_package`]). Whether
//! a toast pops up, under "Do not disturb" too, is Windows' to decide, by
//! the user's settings for that ID.
//!
//! A toast's tag says what it stands for ([`Key`]): a newer one takes the
//! place of the one before. None outlives the app: what stands goes as the
//! app ends ([`clear`]), and at the next start what a crash left.
//!
//! Windows tells a click on a toast to the app's own COM class
//! ([`Activator`]), named beside the ID, as well as to the toast's
//! `Activated` handler (the app from the Store names the class in its
//! package's manifest, `scripts/msix.mjs`, where Windows looks for it
//! instead of the registry). Only through the class may the app put its window in
//! front: the click went to the shell, which refuses the foreground to
//! anyone else, and the window stayed behind the one in front, its taskbar
//! button flashing. For a click on a toast a crash left, Windows starts the
//! app.

use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_host_tauri::notifier::{
    BoxFuture, Close, Key, Notifier, Output, Settings, Shown, Trigger,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;
use windows::{
    core::{
        implement, IUnknown, Interface, Ref, Result as WindowsResult, BOOL, GUID, HSTRING, PCWSTR,
    },
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    Win32::{
        Foundation::CLASS_E_NOAGGREGATION,
        System::{
            Com::{
                CoRegisterClassObject, IClassFactory, IClassFactory_Impl, CLSCTX_LOCAL_SERVER,
                REGCLS_MULTIPLEUSE,
            },
            Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
        },
        UI::Notifications::{
            INotificationActivationCallback, INotificationActivationCallback_Impl,
            NOTIFICATION_USER_INPUT_DATA,
        },
    },
    UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
};

use crate::shell_notifications::{Clicked, LaidBy, Picture, Pictures, Said, CLICKED_EVENT};
use crate::store_package;

/// The group of every toast of the app: a tag alone is not enough to take
/// one away.
const GROUP: &str = "dirac";
/// How long a toast pops up at most. Windows says when it goes, but says
/// nothing of one that never popped up, as under "Do not disturb".
const POPUP: Duration = Duration::from_secs(30);

fn hash(what: impl Hash) -> String {
    let mut hasher = DefaultHasher::new();
    what.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// The tag of the toast that stands for `key`: Windows takes no long one.
fn tag(key: &Key) -> HSTRING {
    HSTRING::from(hash(key))
}

/// `text` as it stands in the toast's XML, which takes no control
/// characters.
fn escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\n' | '\r' | '\t' => out.push(' '),
            c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => {}
            c => out.push(c),
        }
    }
    out
}

/// The toast's content. No sound: the page plays Dirac's own when the user
/// wants one.
fn content(key: &Key, said: &Said, picture: Option<&Path>) -> String {
    let image = picture
        .and_then(|path| tauri::Url::from_file_path(path).ok())
        .map(|url| {
            let src = escaped(url.as_str());
            format!(r#"<image placement="appLogoOverride" src="{src}"/>"#)
        })
        .unwrap_or_default();
    // A call's stays as long as Windows lets one.
    let duration = if matches!(key, Key::Call { .. }) {
        r#" duration="long""#
    } else {
        ""
    };
    // The tag, for the app's COM class.
    let launch = tag(key);
    format!(
        "<toast launch=\"{launch}\"{duration}><visual><binding template=\"ToastGeneric\">\
         <text>{}</text><text>{}</text>{image}</binding></visual>\
         <audio silent=\"true\"/></toast>",
        escaped(&said.title),
        escaped(&said.body),
    )
}

/// The ID Windows knows the app by.
pub fn app_id(app: &AppHandle) -> &str {
    store_package::app_id().unwrap_or(&app.config().identifier)
}

/// Tells Windows the app's name and icon for `app_id`.
fn register(app_id: &str, name: &str, icon: &Path) -> WindowsResult<()> {
    let key = format!(r"Software\Classes\AppUserModelId\{app_id}");
    set_values(
        &key,
        &[("DisplayName", name.into()), ("IconUri", icon.into())],
    )
}

/// Writes string values under `key` in the user's registry; `""` names
/// the key's default value.
fn set_values(key: &str, values: &[(&str, HSTRING)]) -> WindowsResult<()> {
    let key = HSTRING::from(key);
    for (value, data) in values {
        // With the zero at the end.
        let bytes = (data.len() as u32 + 1) * 2;
        let value = (!value.is_empty()).then(|| HSTRING::from(*value));
        // SAFETY: the strings end in a zero, and outlive the call.
        unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                &key,
                value
                    .as_ref()
                    .map_or(PCWSTR::null(), |value| PCWSTR(value.as_ptr())),
                REG_SZ.0,
                Some(data.as_ptr().cast()),
                bytes,
            )
        }
        .ok()?;
    }
    Ok(())
}

/// The app's COM class for clicks on its toasts: the same for an ID at
/// every start.
fn activator_class(app_id: &str) -> GUID {
    let fnv = |seed: u64| {
        app_id.bytes().fold(seed, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3)
        })
    };
    let value =
        (u128::from(fnv(0xcbf2_9ce4_8422_2325)) << 64) | u128::from(fnv(0x8422_2325_cbf2_9ce4));
    // A GUID of version 8, which is the maker's own.
    let value = (value & !(0xf << 76) & !(0x3 << 62)) | (0x8 << 76) | (0x2 << 62);
    GUID::from_u128(value)
}

/// Names the app's COM class beside `app_id`, which Windows starts the
/// app by for a click when it does not run.
fn register_activator(app_id: &str, class: &GUID) -> WindowsResult<()> {
    let class = format!("{{{class:?}}}");
    let program = std::env::current_exe().map_err(|error| {
        windows::core::Error::new(windows::core::HRESULT(-1), error.to_string())
    })?;
    set_values(
        &format!(r"Software\Classes\CLSID\{class}\LocalServer32"),
        &[("", format!("\"{}\"", program.display()).into())],
    )?;
    set_values(
        &format!(r"Software\Classes\AppUserModelId\{app_id}"),
        &[("CustomActivator", class.into())],
    )
}

/// Takes a click on one of the app's toasts, which Windows names by its
/// `launch`, the tag. Windows calls it on the thread that registered it,
/// the main thread, and lets the app take the foreground meanwhile.
#[implement(INotificationActivationCallback)]
struct Activator(Arc<dyn Fn(&str) + Send + Sync>);

impl INotificationActivationCallback_Impl for Activator_Impl {
    fn Activate(
        &self,
        _app_id: &PCWSTR,
        launch: &PCWSTR,
        _data: *const NOTIFICATION_USER_INPUT_DATA,
        _count: u32,
    ) -> WindowsResult<()> {
        // SAFETY: Windows passes a string that ends in a zero, or none.
        let launch = (!launch.is_null())
            .then(|| unsafe { launch.to_string() }.ok())
            .flatten()
            .unwrap_or_default();
        (self.0)(&launch);
        Ok(())
    }
}

#[implement(IClassFactory)]
struct ActivatorFactory(Arc<dyn Fn(&str) + Send + Sync>);

impl IClassFactory_Impl for ActivatorFactory_Impl {
    fn CreateInstance(
        &self,
        outer: Ref<IUnknown>,
        iid: *const GUID,
        object: *mut *mut std::ffi::c_void,
    ) -> WindowsResult<()> {
        if object.is_null() {
            return Err(windows::Win32::Foundation::E_POINTER.into());
        }
        // SAFETY: checked above.
        unsafe { *object = std::ptr::null_mut() };
        if !outer.is_null() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let activator: INotificationActivationCallback = Activator(self.0.clone()).into();
        // SAFETY: `iid` and `object` come from COM as they should.
        unsafe { activator.query(iid, object) }.ok()
    }

    fn LockServer(&self, _lock: BOOL) -> WindowsResult<()> {
        Ok(())
    }
}

/// Registers the app's COM class for clicks on its toasts, for as long as
/// the app runs. On the main thread, whose window messages bring the calls.
fn start_activator(app_id: &str, clicked: Arc<dyn Fn(&str) + Send + Sync>) -> WindowsResult<()> {
    let class = activator_class(app_id);
    let factory: IClassFactory = ActivatorFactory(clicked).into();
    // SAFETY: COM runs on this thread (tao's `OleInitialize`); the
    // registration lasts until the process ends.
    unsafe { CoRegisterClassObject(&class, &factory, CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE) }?;
    if store_package::app_id().is_some() {
        return Ok(());
    }
    register_activator(app_id, &class)
}

/// Runs `call`, which asks Windows something, off the async runtime.
async fn blocking<T: Send + 'static>(
    call: impl FnOnce() -> WindowsResult<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(call)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

/// Whether Windows shows the app's notifications, named as the web's
/// Permissions API does.
pub async fn permission(app_id: String) -> Result<&'static str, String> {
    blocking(move || {
        Ok(if allowed(&app_id) {
            "granted"
        } else {
            "denied"
        })
    })
    .await
}

/// Windows has no setting for an app it has shown nothing of yet.
fn allowed(app_id: &str) -> bool {
    !matches!(
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))
            .and_then(|notifier| notifier.Setting()),
        Ok(NotificationSetting::DisabledForApplication
            | NotificationSetting::DisabledForUser
            | NotificationSetting::DisabledByGroupPolicy)
    )
}

/// The tags of the app's toasts in the notification center.
fn listed(app_id: &str) -> WindowsResult<Vec<HSTRING>> {
    ToastNotificationManager::History()?
        .GetHistoryWithId(&HSTRING::from(app_id))?
        .into_iter()
        .map(|toast| toast.Tag())
        .collect()
}

/// Takes `gone` from the screen and from the notification center.
fn remove(app_id: &str, gone: Vec<(HSTRING, Toast)>) -> WindowsResult<()> {
    let app_id = HSTRING::from(app_id);
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id)?;
    let history = ToastNotificationManager::History()?;
    for (tag, toast) in gone {
        // Refused for one whose popup is over.
        let _ = notifier.Hide(&toast.toast);
        history.RemoveGroupedTagWithId(&tag, &HSTRING::from(GROUP), &app_id)?;
    }
    Ok(())
}

/// Takes away every notification as the app ends: a click on one would
/// start the app again.
pub fn clear(app: &AppHandle) {
    if let Err(error) = clear_all(app_id(app)) {
        eprintln!("notifications were not cleared: {error}");
    }
}

fn clear_all(app_id: &str) -> WindowsResult<()> {
    ToastNotificationManager::History()?.ClearWithId(&HSTRING::from(app_id))
}

/// A toast this run showed.
struct Toast {
    said: Said,
    /// Windows tells its click only while this is held.
    toast: ToastNotification,
    /// Whether its popup went from the screen.
    gone: watch::Receiver<bool>,
}

type OnClick = Arc<dyn Fn(&Key, Option<&Said>) + Send + Sync>;

pub struct WindowsNotifications {
    app_id: String,
    /// Where the pictures are, named by what they show: Windows reads a
    /// toast's whenever it draws it.
    pictures_dir: PathBuf,
    /// The pictures the page gave for the events it has shown now.
    pictures: Arc<Pictures>,
    /// What stands.
    toasts: Arc<Mutex<HashMap<Key, Toast>>>,
    /// Held while notifications are shown or closed, so that each builds on
    /// what the one before left.
    showing: tokio::sync::Mutex<()>,
    on_click: OnClick,
}

/// Starts the app's notifications: the output, and the backend's notifier,
/// which the page's commands reach as `Arc<Notifier>`.
pub fn start(app: &AppHandle) {
    let cache = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let config = app.config();
    let name = config.product_name.as_deref().unwrap_or("Dirac");
    let icon = cache.join("notification-icon.png");
    if store_package::app_id().is_none() {
        let registered = std::fs::create_dir_all(&cache)
            .and_then(|()| std::fs::write(&icon, include_bytes!("../icons/128x128@2x.png")))
            .map_err(|error| error.to_string())
            .and_then(|()| {
                register(&config.identifier, name, &icon).map_err(|error| error.to_string())
            });
        if let Err(error) = registered {
            eprintln!("Windows was not told the app's name and icon: {error}");
        }
    }
    let clicked = app.clone();
    let output = Arc::new(WindowsNotifications {
        app_id: app_id(app).to_owned(),
        pictures_dir: store_package::shared_folder()
            .unwrap_or(cache)
            .join("notification-pictures"),
        pictures: Arc::default(),
        toasts: Arc::default(),
        showing: tokio::sync::Mutex::default(),
        on_click: Arc::new(move |key, said| {
            if let Err(error) = crate::desktop::surface_main_window(&clicked) {
                eprintln!("failed to show the main window for a notification: {error}");
            }
            if let Err(error) = clicked.emit_to("main", CLICKED_EVENT, Clicked::new(key, said)) {
                eprintln!("failed to tell the page about a notification click: {error}");
            }
        }),
    });
    let (activated, toasts, on_click) =
        (app.clone(), output.toasts.clone(), output.on_click.clone());
    let clicked = Arc::new(move |launch: &str| {
        let toast = {
            let mut toasts = toasts.lock().unwrap();
            let key = toasts.keys().find(|key| tag(key) == launch).cloned();
            key.and_then(|key| toasts.remove_entry(&key))
        };
        match toast {
            Some((key, toast)) => on_click(&key, Some(&toast.said)),
            // Taken already, or one a crash left: Windows lets the app in
            // front only now.
            None => {
                if let Err(error) = crate::desktop::surface_main_window(&activated) {
                    eprintln!("failed to show the main window for a notification: {error}");
                }
            }
        }
    });
    if let Err(error) = start_activator(&config.identifier, clicked) {
        eprintln!("clicks on notifications will not bring the window in front: {error}");
    }
    app.manage(output.clone());
    let notifier = Notifier::new(output, Trigger::Page, None);
    app.manage(notifier.clone());
    let app = app.clone();
    notifier.start(Box::new(move |sink| {
        let app = app.clone();
        Box::pin(
            async move { dirac_host_tauri::connect_native(&app, move |down| sink(down)).await },
        )
    }));
}

impl Output for WindowsNotifications {
    fn show<'a>(
        &'a self,
        shown: &'a Shown,
        settings: Settings,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let (key, said) = Said::of(shown, settings, &self.pictures)?;
            if matches!(shown, Shown::Message { replaces: true, .. }) {
                return self.replace(key, said).await;
            }
            let _turn = self.showing.lock().await;
            self.put(key, said, false).await
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let _turn = self.showing.lock().await;
            let gone: Vec<(HSTRING, Toast)> = {
                let mut toasts = self.toasts.lock().unwrap();
                let gone = toasts.extract_if(|key, toast| toast.said.goes(close, key));
                gone.map(|(key, toast)| (tag(&key), toast)).collect()
            };
            if gone.is_empty() {
                return Ok(());
            }
            let app_id = self.app_id.clone();
            blocking(move || remove(&app_id, gone)).await
        })
    }

    // At once, also from a popup on the screen.
    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async {
            let _turn = self.showing.lock().await;
            let standing: Vec<(Key, Said)> = {
                let toasts = self.toasts.lock().unwrap();
                let said =
                    |(key, toast): (&Key, &Toast)| Some((key.clone(), toast.said.without_text()?));
                toasts.iter().filter_map(said).collect()
            };
            let mut done = Ok(());
            for (key, said) in standing {
                let hidden = match self.is_listed(&key).await {
                    Ok(true) => self.put(key, said, true).await,
                    listed => listed.map(|_| ()),
                };
                done = done.and(hidden);
            }
            done
        })
    }

    // What a run that crashed left goes, and its pictures.
    fn connected(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {
            let _turn = self.showing.lock().await;
            if !self.toasts.lock().unwrap().is_empty() {
                return;
            }
            let (app_id, pictures) = (self.app_id.clone(), self.pictures_dir.clone());
            let cleared = blocking(move || {
                let _ = std::fs::remove_dir_all(pictures);
                clear_all(&app_id)
            });
            if let Err(error) = cleared.await {
                eprintln!("notifications an earlier run left were not cleared: {error}");
            }
        })
    }
}

impl WindowsNotifications {
    /// Shows a plain informational toast (such as the close-to-tray note)
    /// under the app's own ID. False when Windows has them turned off.
    pub async fn show_notice(&self, title: &str, body: &str) -> Result<bool, String> {
        let app_id = self.app_id.clone();
        let xml_body = format!(
            "<toast><visual><binding template=\"ToastGeneric\">\
             <text>{}</text><text>{}</text></binding></visual></toast>",
            escaped(title),
            escaped(body),
        );
        blocking(move || {
            if !allowed(&app_id) {
                return Ok(false);
            }
            let xml = XmlDocument::new()?;
            xml.LoadXml(&HSTRING::from(xml_body))?;
            let toast = ToastNotification::CreateToastNotification(&xml)?;
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(&*app_id))?
                .Show(&toast)?;
            Ok(true)
        })
        .await
    }

    /// Lays `picture` by for the notification of `event_id`, until what
    /// this returns is dropped.
    pub fn lay_by(&self, event_id: &str, picture: Option<Picture>) -> Option<LaidBy> {
        self.pictures.lay_by(event_id, picture)
    }

    /// Puts `picture` into the notification of `key` while it still stands
    /// for `event_id`: a newer message's, or one closed, is left as it is.
    pub async fn set_picture(
        &self,
        key: Key,
        event_id: &str,
        picture: Picture,
    ) -> Result<(), String> {
        let picture = Some(Arc::new(picture));
        self.change(key, event_id, |said| {
            Some(Said {
                picture: picture.clone(),
                ..said.clone()
            })
        })
        .await
    }

    /// Puts `now` in the place of what stands for its event (`Said::replaced_by`).
    async fn replace(&self, key: Key, now: Said) -> Result<(), String> {
        let event_id = now.event_id.clone().unwrap_or_default();
        self.change(key, &event_id, |said| said.replaced_by(&now))
            .await
    }

    /// Changes what the notification of `key` says while it stands for
    /// `event_id`. Windows takes a popup from the screen when its toast is
    /// replaced, so this waits for the popup to go by itself.
    async fn change(
        &self,
        key: Key,
        event_id: &str,
        changed: impl Fn(&Said) -> Option<Said>,
    ) -> Result<(), String> {
        let standing = || {
            let toasts = self.toasts.lock().unwrap();
            let toast = toasts.get(&key)?;
            (toast.said.event_id.as_deref() == Some(event_id))
                .then(|| (toast.said.clone(), toast.gone.clone()))
        };
        let Some((_, mut gone)) = standing() else {
            return Ok(());
        };
        let _ = tokio::time::timeout(POPUP, gone.wait_for(|gone| *gone)).await;
        let _turn = self.showing.lock().await;
        let Some(said) = standing().and_then(|(said, _)| changed(&said)) else {
            return Ok(());
        };
        if !self.is_listed(&key).await? {
            return Ok(());
        }
        self.put(key, said, true).await
    }

    /// Whether the notification of `key` is in the notification center.
    async fn is_listed(&self, key: &Key) -> Result<bool, String> {
        let app_id = self.app_id.clone();
        Ok(blocking(move || listed(&app_id)).await?.contains(&tag(key)))
    }

    /// Shows `said` as the notification of `key`, in the place of the one
    /// before. With `quiet`, it changes what stands in the notification
    /// center and does not pop up. The caller holds `showing`.
    async fn put(&self, key: Key, said: Said, quiet: bool) -> Result<(), String> {
        let file = said.picture.as_ref().and_then(|picture| {
            self.keep(picture)
                .inspect_err(|error| eprintln!("a notification's picture was not kept: {error}"))
                .ok()
        });
        let (app_id, toasts, on_click) = (
            self.app_id.clone(),
            self.toasts.clone(),
            self.on_click.clone(),
        );
        blocking(move || {
            // The user's word: not a failure.
            if !allowed(&app_id) {
                return Ok(());
            }
            let xml = XmlDocument::new()?;
            xml.LoadXml(&HSTRING::from(content(&key, &said, file.as_deref())))?;
            let toast = ToastNotification::CreateToastNotification(&xml)?;
            toast.SetTag(&tag(&key))?;
            toast.SetGroup(&HSTRING::from(GROUP))?;
            toast.SetSuppressPopup(quiet)?;
            let (went, gone) = watch::channel(quiet);
            toast.Dismissed(&TypedEventHandler::new(move |_, _| {
                let _ = went.send(true);
                Ok(())
            }))?;
            let (clicked, standing) = (key.clone(), toasts.clone());
            // Windows calls the app's COM class too: whichever comes first
            // takes the toast.
            toast.Activated(&TypedEventHandler::new(move |_, _| {
                let toast = standing.lock().unwrap().remove(&clicked);
                if let Some(toast) = toast {
                    on_click(&clicked, Some(&toast.said));
                }
                Ok(())
            }))?;
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(&*app_id))?
                .Show(&toast)?;
            let toast = Toast { said, toast, gone };
            toasts.lock().unwrap().insert(key, toast);
            Ok(())
        })
        .await
    }

    /// The file with `picture`.
    fn keep(&self, picture: &Picture) -> Result<PathBuf, String> {
        let name = hash((picture.width, picture.height, &picture.rgba));
        let file = self.pictures_dir.join(format!("{name}.png"));
        if !file.exists() {
            std::fs::create_dir_all(&self.pictures_dir).map_err(|error| error.to_string())?;
            std::fs::write(&file, picture.png()?).map_err(|error| error.to_string())?;
        }
        Ok(file)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn room(room: &str) -> Key {
        Key::Room {
            account: "@ana:example.org".into(),
            room_id: room.into(),
        }
    }

    fn said(event_id: &str, title: &str) -> Said {
        Said {
            event_id: Some(event_id.into()),
            title: title.into(),
            body: format!("Bo: boots on for {event_id}"),
            plain: Some("New inbox notification from Bo".into()),
            picture: None,
        }
    }

    fn with(picture: &Picture, said: Said) -> Said {
        Said {
            picture: Some(Arc::new(picture.clone())),
            ..said
        }
    }

    #[test]
    fn a_toast_says_what_it_is_told_and_nothing_as_markup() {
        let picture = std::env::temp_dir().join("a picture.png");
        let said = said("$1", "Trail <crew> & \"co\"\u{1}\n🥾");
        let xml = content(&room("!a"), &said, Some(&picture));
        let parsed = XmlDocument::new().unwrap();
        parsed.LoadXml(&HSTRING::from(&*xml)).unwrap();
        let texts = parsed.GetElementsByTagName(&"text".into()).unwrap();
        assert_eq!(
            texts.Item(0).unwrap().InnerText().unwrap().to_string(),
            "Trail <crew> & \"co\" 🥾"
        );
        assert!(xml.contains("a%20picture.png"));
        assert!(xml.contains("<audio silent=\"true\"/>"));
        assert!(!xml.contains("duration"));
        let call_key = Key::Call {
            account: "@ana:example.org".into(),
            call: "!a|@bo:example.org|PHONE".into(),
        };
        let call = content(&call_key, &said, None);
        assert!(call.starts_with(&format!(
            "<toast launch=\"{}\" duration=\"long\">",
            tag(&call_key)
        )));
    }

    /// Windows keeps the class in the user's registry, so it stays as it is.
    #[test]
    fn the_class_for_clicks_stays_the_same() {
        let class = activator_class("chat.dirac.dev");
        assert_eq!(format!("{class:?}"), "1744A531-416D-8623-AC6B-7A956E95ED2A");
        assert_ne!(activator_class("chat.dirac"), class);
    }

    /// The package's manifest names the class of the app from the Store
    /// (`STORE_ACTIVATOR` in `scripts/msix.mjs`).
    #[test]
    fn the_store_apps_class_is_the_one_its_manifest_names() {
        let identifier = store_package::own_identifier("chat.dirac");
        assert_eq!(
            format!("{:?}", activator_class(&identifier)),
            "30C817B7-2FA9-8EDD-868C-9B3638597694"
        );
    }

    /// Against Windows itself, whose notification center lists what the app
    /// shows.
    #[test]
    fn windows_lists_what_stands_with_its_picture() {
        let app_id = "chat.dirac.notification-test";
        let dir = std::env::temp_dir().join(format!("dirac-toasts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let icon = dir.join("icon.png");
        std::fs::write(&icon, include_bytes!("../icons/128x128@2x.png")).unwrap();
        register(app_id, "Dirac Notification Test", &icon).unwrap();
        let clicks = Arc::new(Mutex::new(Vec::new()));
        let clicked = clicks.clone();
        let output = WindowsNotifications {
            app_id: app_id.into(),
            pictures_dir: dir.join("pictures"),
            pictures: Arc::default(),
            toasts: Arc::default(),
            showing: tokio::sync::Mutex::default(),
            on_click: Arc::new(move |key, said| {
                let event = said.and_then(|said| said.event_id.clone());
                clicked.lock().unwrap().push((key.clone(), event));
            }),
        };
        let tile = |pixel: [u8; 4]| Picture {
            width: 96,
            height: 96,
            rgba: pixel.repeat(96 * 96),
        };
        // The content Windows keeps for a room, by its tag.
        let standing = |key: &Key| {
            let wanted = tag(key);
            ToastNotificationManager::History()
                .unwrap()
                .GetHistoryWithId(&HSTRING::from(app_id))
                .unwrap()
                .into_iter()
                .find(|toast| toast.Tag().unwrap() == wanted)
                .map(|toast| toast.Content().unwrap().GetXml().unwrap().to_string())
        };
        let settled = || tokio::time::sleep(Duration::from_millis(1500));
        // How long each step stays on the screen, for someone who looks.
        let look = std::env::var("DIRAC_TOAST_LOOK").ok();
        let look = Duration::from_secs(look.and_then(|s| s.parse().ok()).unwrap_or(0));
        tauri::async_runtime::block_on(async {
            output.connected().await;
            settled().await;
            assert_eq!(permission(app_id.into()).await.unwrap(), "granted");
            let first = tile([192, 48, 224, 255]);
            let second = tile([18, 196, 114, 255]);
            let a = || room("!a");
            output
                .put(a(), with(&first, said("$1", "Trail crew")), false)
                .await
                .unwrap();
            output
                .put(room("!b"), with(&first, said("$2", "Bo")), false)
                .await
                .unwrap();
            settled().await;
            assert_eq!(listed(app_id).unwrap().len(), 2);
            let before = standing(&a()).unwrap();
            assert!(before.contains("Trail crew") && before.contains("appLogoOverride"));
            assert!(before.contains("Bo: boots on for $1"));

            // A newer message takes the place of the one before.
            output
                .put(a(), said("$3", "Trail crew"), false)
                .await
                .unwrap();
            settled().await;
            assert_eq!(listed(app_id).unwrap().len(), 2);
            assert!(!standing(&a()).unwrap().contains("appLogoOverride"));

            // A late picture goes to the event that stands, and only to it.
            output.set_picture(a(), "$1", second.clone()).await.unwrap();
            assert!(!standing(&a()).unwrap().contains("appLogoOverride"));
            output.set_picture(a(), "$3", second.clone()).await.unwrap();
            settled().await;
            let late = standing(&a()).unwrap();
            assert!(late.contains("appLogoOverride") && late != before);

            // So does what a message says that could be read only later,
            // which keeps the picture.
            let readable = |event: &str| Said {
                body: "Bo: gaiters too".into(),
                ..said(event, "Trail crew")
            };
            output.replace(a(), readable("$1")).await.unwrap();
            assert_eq!(standing(&a()).unwrap(), late);
            output.replace(a(), readable("$3")).await.unwrap();
            settled().await;
            let text = standing(&a()).unwrap();
            assert!(text.contains("Bo: gaiters too") && text.contains("appLogoOverride"));

            // Not to say it any more.
            output.hide_text().await.unwrap();
            settled().await;
            for key in [a(), room("!b")] {
                let hidden = standing(&key).unwrap();
                assert!(hidden.contains("New inbox notification from Bo"));
                assert!(!hidden.contains("gaiters") && !hidden.contains("boots"));
            }

            // Another message's deletion leaves it.
            let deleted = |event: &str| Close::Event {
                account: "@ana:example.org".into(),
                room_id: "!a".into(),
                event_id: event.into(),
            };
            output.close(&deleted("$1")).await.unwrap();
            settled().await;
            assert_eq!(listed(app_id).unwrap().len(), 2);

            tokio::time::sleep(look).await;
            // Read: the room's goes, the other stays.
            let read = Close::Rooms {
                account: "@ana:example.org".into(),
                room_ids: vec!["!a".into()],
            };
            output.close(&read).await.unwrap();
            settled().await;
            assert_eq!(listed(app_id).unwrap(), vec![tag(&room("!b"))]);
            output.set_picture(a(), "$3", second).await.unwrap();
            // Its own takes it away.
            output
                .put(a(), said("$4", "Trail crew"), false)
                .await
                .unwrap();
            settled().await;
            assert_eq!(listed(app_id).unwrap().len(), 2);
            output.close(&deleted("$4")).await.unwrap();
            settled().await;
            assert_eq!(listed(app_id).unwrap(), vec![tag(&room("!b"))]);
            output.close(&Close::All).await.unwrap();
            settled().await;
            assert!(listed(app_id).unwrap().is_empty());
        });
        println!("clicks: {:?}", clicks.lock().unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }
}
