//! The desktop app's own system notifications on macOS, where WKWebView
//! refuses the page's: it answers every request for the permission with
//! "denied". The User Notifications output of the backend's notifier
//! (`dirac_host_tauri::notifier`), which works as the Linux app's does
//! (`linux_notifications`): the page names the event, the notifier decides,
//! and this side writes the text, with the picture the page gives.
//!
//! macOS shows the app's icon beside every notification. The chat's picture
//! is its attachment, which macOS draws at the other end; the place of the
//! icon is only given to apps Apple lets send "communication" notifications.
//!
//! A notification's identifier says what it stands for ([`Key`]): a newer one
//! takes the place of the one before, and a click or a close finds it by that
//! alone. macOS gives an app its notifications only when it runs from its
//! bundle: an app run without one (`tauri dev`) shows none.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    ptr::NonNull,
    sync::{Arc, Mutex},
    time::Duration,
};

use block2::{DynBlock, RcBlock};
use dirac_host_tauri::notifier::{
    BoxFuture, Close, Key, Notifier, Output, Settings, Shown, Trigger,
};
use objc2::{
    define_class, msg_send,
    rc::Retained,
    runtime::{Bool, ProtocolObject},
    AnyThread, DefinedClass,
};
use objc2_foundation::{NSArray, NSBundle, NSError, NSObject, NSObjectProtocol, NSString, NSURL};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationAttachment, UNNotificationInterruptionLevel, UNNotificationPresentationOptions,
    UNNotificationRequest, UNNotificationResponse, UNNotificationSettings,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

use crate::shell_notifications::{Clicked, Clicks, LaidBy, Picture, Pictures, Said};

/// How long macOS may take to answer.
const DEADLINE: Duration = Duration::from_secs(5);
/// How long the app's end waits for its notifications to be closed.
const LAST_CLOSES: Duration = Duration::from_secs(1);

/// The identifier of the notification that stands for `key`.
fn identifier(key: &Key) -> String {
    match key {
        Key::Room { account, room_id } => serde_json::json!(["room", account, room_id]),
        Key::Invites { account } => serde_json::json!(["invites", account]),
        Key::SignIn { account } => serde_json::json!(["sign-in", account]),
        Key::Call { account, call } => serde_json::json!(["call", account, call]),
    }
    .to_string()
}

/// What the notification `identifier` stands for, if it is one of these.
fn key_of(identifier: &str) -> Option<Key> {
    let parts: Vec<String> = serde_json::from_str(identifier).ok()?;
    match parts.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["room", account, room_id] => Some(Key::Room {
            account: account.to_owned(),
            room_id: room_id.to_owned(),
        }),
        ["invites", account] => Some(Key::Invites {
            account: account.to_owned(),
        }),
        ["sign-in", account] => Some(Key::SignIn {
            account: account.to_owned(),
        }),
        ["call", account, call] => Some(Key::Call {
            account: account.to_owned(),
            call: call.to_owned(),
        }),
        _ => None,
    }
}

/// Writes `picture` to a file of its own in `dir`: macOS takes attachments
/// from files, and takes the file away as it does.
fn write_picture(dir: &Path, picture: &Picture) -> Result<PathBuf, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("{}.png", NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&path, picture.png()?).map_err(|error| error.to_string())?;
    Ok(path)
}

/// The app's notification center; none for an app that runs without its
/// bundle, which macOS would end for asking.
fn center() -> Option<Retained<UNUserNotificationCenter>> {
    NSBundle::mainBundle()
        .bundleIdentifier()
        .map(|_| UNUserNotificationCenter::currentNotificationCenter())
}

/// What a completion handler of macOS hands over.
async fn answer<T>(receiver: oneshot::Receiver<T>) -> Result<T, String> {
    tokio::time::timeout(DEADLINE, receiver)
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| "macOS does not answer".to_owned())
}

/// The handle a completion handler, which may be called from any thread,
/// answers through once.
struct Answer<T>(Mutex<Option<oneshot::Sender<T>>>);

impl<T> Answer<T> {
    fn new() -> (Self, oneshot::Receiver<T>) {
        let (sender, receiver) = oneshot::channel();
        (Answer(Mutex::new(Some(sender))), receiver)
    }

    fn give(&self, value: T) {
        if let Some(sender) = self.0.lock().unwrap().take() {
            let _ = sender.send(value);
        }
    }
}

/// What the user said to the app's notifications.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Permission {
    Granted,
    Denied,
    /// Not answered yet.
    Prompt,
}

impl Permission {
    /// As the web's Permissions API names it.
    pub fn name(self) -> &'static str {
        match self {
            Permission::Granted => "granted",
            Permission::Denied => "denied",
            Permission::Prompt => "prompt",
        }
    }
}

pub async fn permission() -> Result<Permission, String> {
    let receiver = {
        let Some(center) = center() else {
            return Ok(Permission::Denied);
        };
        let (answer, receiver) = Answer::new();
        center.getNotificationSettingsWithCompletionHandler(&RcBlock::new(
            move |settings: NonNull<UNNotificationSettings>| {
                // SAFETY: macOS hands over its settings for the call.
                let status = unsafe { settings.as_ref() }.authorizationStatus();
                answer.give(match status {
                    UNAuthorizationStatus::NotDetermined => Permission::Prompt,
                    UNAuthorizationStatus::Denied => Permission::Denied,
                    _ => Permission::Granted,
                });
            },
        ));
        receiver
    };
    answer(receiver).await
}

/// Has macOS ask the user whether the app may notify; once the user
/// answered, it asks no more.
pub fn ask() {
    let Some(center) = center() else {
        return;
    };
    center.requestAuthorizationWithOptions_completionHandler(
        UNAuthorizationOptions::Alert,
        &RcBlock::new(|_: Bool, error: *mut NSError| {
            // SAFETY: null, or an error macOS hands over for the call.
            if let Some(error) = unsafe { error.as_ref() } {
                eprintln!(
                    "macOS gives the app no notifications: {}",
                    error.localizedDescription()
                );
            }
        }),
    );
}

/// Gives macOS the notification of `key`, in the place of the one before;
/// answered once macOS took it. With `quiet`, it changes what is shown and is
/// not presented as news.
fn add(
    key: &Key,
    said: &Said,
    picture: Option<&Path>,
    quiet: bool,
) -> Result<oneshot::Receiver<Result<(), String>>, String> {
    let center = center().ok_or("the app does not run from its bundle")?;
    let id = NSString::from_str(&identifier(key));
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&said.title));
    content.setBody(&NSString::from_str(&said.body));
    content.setThreadIdentifier(&id);
    if quiet {
        content.setInterruptionLevel(UNNotificationInterruptionLevel::Passive);
    }
    if let Some(path) = picture {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        // SAFETY: no options are given.
        let attachment = unsafe {
            UNNotificationAttachment::attachmentWithIdentifier_URL_options_error(
                &NSString::from_str("picture"),
                &url,
                None,
            )
        };
        match attachment {
            Ok(attachment) => content.setAttachments(&NSArray::from_retained_slice(&[attachment])),
            // Without its picture rather than not at all.
            Err(error) => eprintln!(
                "macOS did not take a notification's picture: {}",
                error.localizedDescription()
            ),
        }
    }
    // No sound: the page plays Dirac's own when the user wants one.
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
    let (answer, receiver) = Answer::new();
    center.addNotificationRequest_withCompletionHandler(
        &request,
        Some(&RcBlock::new(move |error: *mut NSError| {
            // SAFETY: null, or an error macOS hands over for the call.
            answer.give(match unsafe { error.as_ref() } {
                None => Ok(()),
                Some(error) => Err(error.localizedDescription().to_string()),
            });
        })),
    );
    Ok(receiver)
}

/// What the app's notifications that macOS lists stand for.
async fn listed() -> Result<Vec<Key>, String> {
    let receiver = {
        let Some(center) = center() else {
            return Ok(Vec::new());
        };
        let (answer, receiver) = Answer::new();
        center.getDeliveredNotificationsWithCompletionHandler(&RcBlock::new(
            move |listed: NonNull<NSArray<UNNotification>>| {
                // SAFETY: macOS hands over its list for the call.
                let listed = unsafe { listed.as_ref() };
                answer.give(
                    listed
                        .iter()
                        .filter_map(|one| key_of(&one.request().identifier().to_string()))
                        .collect(),
                );
            },
        ));
        receiver
    };
    answer(receiver).await
}

fn remove(keys: &[Key]) {
    let Some(center) = center().filter(|_| !keys.is_empty()) else {
        return;
    };
    let ids: Vec<_> = keys
        .iter()
        .map(|key| NSString::from_str(&identifier(key)))
        .collect();
    center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&ids));
}

pub struct MacNotifications {
    /// Where pictures are put for macOS to take.
    pictures_dir: PathBuf,
    /// The pictures the page gave for the events it has shown now.
    pictures: Arc<Pictures>,
    /// What the notifications this run showed say.
    said: Mutex<HashMap<Key, Said>>,
    /// Held while notifications are shown or closed, so that each builds on
    /// what the one before left.
    showing: tokio::sync::Mutex<()>,
}

/// Starts the app's notifications: the output, and the backend's notifier,
/// which the page's commands reach as `Arc<Notifier>`.
pub fn start(app: &AppHandle) {
    let output = Arc::new(MacNotifications {
        pictures_dir: app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
            .join("notification-pictures"),
        pictures: Arc::default(),
        said: Mutex::default(),
        showing: tokio::sync::Mutex::default(),
    });
    app.manage(output.clone());
    let notifier = Notifier::new(output, Trigger::Page, None);
    app.manage(notifier.clone());
    if let Some(center) = center() {
        let delegate = Delegate::new(app.clone());
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds it weakly, and needs it for as long as the app
        // runs.
        std::mem::forget(delegate);
    }
    let app = app.clone();
    notifier.start(Box::new(move |sink| {
        let app = app.clone();
        Box::pin(
            async move { dirac_host_tauri::connect_native(&app, move |down| sink(down)).await },
        )
    }));
}

/// Takes away every notification as the app ends: what is read elsewhere
/// from now on, or a call that rings no more, would stand until the next
/// start.
pub fn clear() {
    let Some(center) = center() else {
        return;
    };
    center.removeAllDeliveredNotifications();
    // macOS takes that later: once it lists what is left, it has.
    let taken = async { tokio::time::timeout(LAST_CLOSES, listed()).await };
    let _ = tauri::async_runtime::block_on(taken);
}

impl Output for MacNotifications {
    fn show<'a>(
        &'a self,
        shown: &'a Shown,
        settings: Settings,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let (key, said) = Said::of(shown, settings, &self.pictures)?;
            let _turn = self.showing.lock().await;
            if matches!(shown, Shown::Message { replaces: true, .. }) {
                return self.change(key, |stands| stands.replaced_by(&said)).await;
            }
            self.put(key, said, false).await
        })
    }

    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async {
            let _turn = self.showing.lock().await;
            let keys: Vec<Key> = self.said.lock().unwrap().keys().cloned().collect();
            let mut done = Ok(());
            for key in keys {
                done = done.and(self.change(key, Said::without_text).await);
            }
            done
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let _turn = self.showing.lock().await;
            // What this run showed, which macOS may not list yet, and what it
            // lists.
            let left = listed().await.unwrap_or_default();
            let gone: Vec<Key> = {
                let mut said = self.said.lock().unwrap();
                let left = left.into_iter().filter(|key| !said.contains_key(key));
                let mut gone: Vec<Key> = left.filter(|key| close.matches(key)).collect();
                gone.extend(
                    said.extract_if(|key, said| said.goes(close, key))
                        .map(|(key, _)| key),
                );
                gone
            };
            remove(&gone);
            Ok(())
        })
    }

    // What an earlier run left goes: what was read since is not known here.
    fn connected(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {
            let _turn = self.showing.lock().await;
            let mut left = listed().await.unwrap_or_default();
            let said = self.said.lock().unwrap();
            left.retain(|key| !said.contains_key(key));
            remove(&left);
        })
    }
}

impl MacNotifications {
    /// Shows a plain informational notice (such as the close-to-tray note).
    /// False when the user has not allowed notifications.
    pub async fn show_notice(&self, title: &str, body: &str) -> Result<bool, String> {
        match permission().await? {
            Permission::Granted => {}
            Permission::Denied | Permission::Prompt => return Ok(false),
        }
        let receiver = {
            let center = center().ok_or("the app does not run from its bundle")?;
            let id = NSString::from_str("close-to-tray");
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(title));
            content.setBody(&NSString::from_str(body));
            let request =
                UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
            let (answer, receiver) = Answer::new();
            center.addNotificationRequest_withCompletionHandler(
                &request,
                Some(&RcBlock::new(move |error: *mut NSError| {
                    // SAFETY: null, or an error macOS hands over for the call.
                    answer.give(match unsafe { error.as_ref() } {
                        None => Ok(()),
                        Some(error) => Err(error.localizedDescription().to_string()),
                    });
                })),
            );
            receiver
        };
        answer(receiver).await.and_then(|taken| taken)?;
        Ok(true)
    }

    /// Lays `picture` by for the notification of `event_id`, until what
    /// this returns is dropped.
    pub fn lay_by(&self, event_id: &str, picture: Option<Picture>) -> Option<LaidBy> {
        self.pictures.lay_by(event_id, picture)
    }

    /// Puts `picture` into the notification of `key` while macOS still lists
    /// it for `event_id`: a newer message's, or one closed, is left as it is.
    pub async fn set_picture(
        &self,
        key: Key,
        event_id: &str,
        picture: Picture,
    ) -> Result<(), String> {
        let _turn = self.showing.lock().await;
        let picture = Some(Arc::new(picture));
        self.change(key, |said| {
            (said.event_id.as_deref() == Some(event_id)).then(|| Said {
                picture: picture.clone(),
                ..said.clone()
            })
        })
        .await
    }

    /// Changes what the notification of `key` says while macOS still lists
    /// it. The caller holds `showing`.
    async fn change(
        &self,
        key: Key,
        changed: impl Fn(&Said) -> Option<Said>,
    ) -> Result<(), String> {
        let Some(said) = self.said.lock().unwrap().get(&key).and_then(changed) else {
            return Ok(());
        };
        if !listed().await?.contains(&key) {
            return Ok(());
        }
        self.put(key, said, true).await
    }

    /// Shows `said` as the notification of `key`; the caller holds
    /// `showing`.
    async fn put(&self, key: Key, said: Said, quiet: bool) -> Result<(), String> {
        match permission().await? {
            Permission::Granted => {}
            // The user's word: not a failure.
            Permission::Denied => return Ok(()),
            Permission::Prompt => return Err("the user was not asked yet".to_owned()),
        }
        let file = said.picture.as_ref().and_then(|picture| {
            write_picture(&self.pictures_dir, picture)
                .inspect_err(|error| eprintln!("a notification's picture was not kept: {error}"))
                .ok()
        });
        let taken = match add(&key, &said, file.as_deref(), quiet) {
            Ok(receiver) => answer(receiver).await.and_then(|taken| taken),
            Err(error) => Err(error),
        };
        // macOS took the file, unless it refused it.
        if let Some(file) = file {
            let _ = std::fs::remove_file(file);
        }
        taken?;
        self.said.lock().unwrap().insert(key, said);
        Ok(())
    }
}

define_class!(
    // SAFETY: NSObject asks nothing of its subclasses, and this one has no
    // `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "DiracNotificationDelegate"]
    #[ivars = AppHandle]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        // macOS shows nothing of an app in front unless told to: the page
        // has left out what the user has before them.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            notification: &UNNotification,
            present: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let quiet = notification.request().content().interruptionLevel()
                == UNNotificationInterruptionLevel::Passive;
            present.call((if quiet {
                UNNotificationPresentationOptions::List
            } else {
                UNNotificationPresentationOptions::List | UNNotificationPresentationOptions::Banner
            },));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            done: &DynBlock<dyn Fn()>,
        ) {
            let id = response.notification().request().identifier().to_string();
            if let Some(key) = key_of(&id) {
                let app = self.ivars();
                let said = app
                    .try_state::<Arc<MacNotifications>>()
                    .and_then(|output| output.said.lock().unwrap().remove(&key));
                if let Err(error) = crate::desktop::surface_main_window(app) {
                    eprintln!("failed to show the main window for a notification: {error}");
                }
                // One an earlier run left may have started the app.
                Clicks::tell(app, Clicked::new(&key, said.as_ref()));
            }
            done.call(());
        }
    }
);

impl Delegate {
    fn new(app: AppHandle) -> Retained<Self> {
        let this = Self::alloc().set_ivars(app);
        // SAFETY: `NSObject`'s own `init`.
        unsafe { msg_send![super(this), init] }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_identifier_says_what_its_notification_stands_for() {
        for key in [
            Key::Room {
                account: "@ana:example.org".into(),
                room_id: "!a|\"b:example.org".into(),
            },
            Key::Invites {
                account: "@ana:example.org".into(),
            },
            Key::SignIn {
                account: "@ana:example.org".into(),
            },
            Key::Call {
                account: "@ana:example.org".into(),
                call: "!a:example.org|@bo:example.org|PHONE".into(),
            },
        ] {
            assert_eq!(key_of(&identifier(&key)), Some(key));
        }
        assert_eq!(key_of("another"), None);
        assert_eq!(key_of(r#"["room","@ana:example.org"]"#), None);
    }

    /// The body of what macOS lists for `key`.
    async fn body_of(key: &Key) -> Option<String> {
        let wanted = identifier(key);
        let (answer, receiver) = Answer::new();
        center()?.getDeliveredNotificationsWithCompletionHandler(&RcBlock::new(
            move |listed: NonNull<NSArray<UNNotification>>| {
                let listed = unsafe { listed.as_ref() };
                answer.give(
                    listed
                        .iter()
                        .map(|one| one.request())
                        .find(|request| request.identifier().to_string() == wanted)
                        .map(|request| request.content().body().to_string()),
                );
            },
        ));
        super::answer(receiver).await.unwrap()
    }

    /// The title of what macOS lists for `key`, and its picture: the name of
    /// the file macOS keeps it in, which it makes from what the picture
    /// shows. Not even the app may read the file.
    async fn shown_for(key: &Key) -> Option<(String, String)> {
        let wanted = identifier(key);
        let (answer, receiver) = Answer::new();
        center()?.getDeliveredNotificationsWithCompletionHandler(&RcBlock::new(
            move |listed: NonNull<NSArray<UNNotification>>| {
                let listed = unsafe { listed.as_ref() };
                let one = listed
                    .iter()
                    .map(|one| one.request())
                    .find(|request| request.identifier().to_string() == wanted);
                answer.give(one.map(|request| {
                    let content = request.content();
                    let picture = content
                        .attachments()
                        .iter()
                        .next()
                        .and_then(|picture| picture.URL().lastPathComponent())
                        .map(|name| name.to_string())
                        .unwrap_or_default();
                    (content.title().to_string(), picture)
                }));
            },
        ));
        super::answer(receiver).await.unwrap()
    }

    /// Against macOS itself, which takes notifications only from an app
    /// bundle: copy the test binary into one with a bundle identifier of its
    /// own, sign it ad hoc, and open it with `--ignored --exact
    /// mac_notifications::tests::macos_shows_the_picture`. It asks for
    /// quiet delivery, which macOS grants without asking the user.
    #[test]
    #[ignore = "needs an app bundle on macOS"]
    fn macos_shows_the_picture() {
        let output = MacNotifications {
            pictures_dir: std::env::temp_dir().join("dirac-notification-test"),
            pictures: Arc::default(),
            said: Mutex::default(),
            showing: tokio::sync::Mutex::default(),
        };
        let key = |room: &str| Key::Room {
            account: "@ana:example.org".into(),
            room_id: room.into(),
        };
        let tile = |pixel: [u8; 4]| Picture {
            width: 128,
            height: 128,
            rgba: pixel.repeat(128 * 128),
        };
        const FIRST: [u8; 4] = [192, 48, 224, 255];
        const LATER: [u8; 4] = [18, 196, 114, 255];
        let said = |title: &str| Said {
            event_id: Some("$1".into()),
            title: title.into(),
            body: "Bo: Boots on?".into(),
            plain: Some("New inbox notification from Bo".into()),
            picture: Some(Arc::new(tile(FIRST))),
        };
        let settled = || tokio::time::sleep(Duration::from_secs(1));
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let receiver = {
                    let (answer, receiver) = Answer::new();
                    center()
                        .expect("not in a bundle")
                        .requestAuthorizationWithOptions_completionHandler(
                            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Provisional,
                            &RcBlock::new(move |granted: Bool, error: *mut NSError| {
                                let error = unsafe { error.as_ref() };
                                answer.give((
                                    granted.as_bool(),
                                    error.map(|error| error.localizedDescription().to_string()),
                                ));
                            }),
                        );
                    receiver
                };
                assert_eq!(super::answer(receiver).await, Ok((true, None)));
                assert_eq!(permission().await, Ok(Permission::Granted));
                for room in ["!a", "!b"] {
                    output
                        .put(key(room), said("Trail crew"), false)
                        .await
                        .unwrap();
                }
                settled().await;
                let first = shown_for(&key("!a")).await.unwrap();
                assert_eq!(first.0, "Trail crew");
                assert!(first.1.ends_with(".png"), "no picture: {first:?}");
                assert_eq!(shown_for(&key("!b")).await.as_ref(), Some(&first));

                // The picture that comes late, for what is still shown only.
                let late = |event| output.set_picture(key("!a"), event, tile(LATER));
                late("$0").await.unwrap();
                settled().await;
                assert_eq!(shown_for(&key("!a")).await.as_ref(), Some(&first));
                late("$1").await.unwrap();
                settled().await;
                let later = shown_for(&key("!a")).await.unwrap();
                assert_eq!(later.0, "Trail crew");
                assert!(later.1.ends_with(".png") && later.1 != first.1);

                // What it says that could be read only later, and without it,
                // both with the picture that is there.
                let now = Said {
                    body: "Bo: Gaiters too".into(),
                    ..said("Trail crew")
                };
                assert_eq!(body_of(&key("!a")).await.unwrap(), "Bo: Boots on?");
                let replaced = |stands: &Said| stands.replaced_by(&now);
                output.change(key("!a"), replaced).await.unwrap();
                settled().await;
                assert_eq!(body_of(&key("!a")).await.unwrap(), "Bo: Gaiters too");
                output.hide_text().await.unwrap();
                settled().await;
                for room in ["!a", "!b"] {
                    assert_eq!(
                        body_of(&key(room)).await.unwrap(),
                        "New inbox notification from Bo"
                    );
                    let shown = shown_for(&key(room)).await.unwrap();
                    assert!(shown.1.ends_with(".png"), "no picture: {shown:?}");
                }
                // Another message's deletion leaves it.
                let deleted = |room: &str, event: &str| Close::Event {
                    account: "@ana:example.org".into(),
                    room_id: room.into(),
                    event_id: event.into(),
                };
                output.close(&deleted("!a", "$0")).await.unwrap();
                settled().await;
                assert_eq!(listed().await.unwrap().len(), 2);

                // Read: the room's goes, the other stays.
                let read = Close::Rooms {
                    account: "@ana:example.org".into(),
                    room_ids: vec!["!a".into()],
                };
                output.close(&read).await.unwrap();
                settled().await;
                assert_eq!(listed().await.unwrap(), vec![key("!b")]);
                late("$1").await.unwrap();
                output.close(&deleted("!b", "$1")).await.unwrap();
                settled().await;
                assert_eq!(listed().await.unwrap(), vec![]);
                output
                    .put(key("!b"), said("Trail crew"), false)
                    .await
                    .unwrap();
                settled().await;
                output.close(&Close::All).await.unwrap();
                settled().await;
                assert_eq!(listed().await.unwrap(), vec![]);

                // The app's end.
                output
                    .put(key("!b"), said("Trail crew"), false)
                    .await
                    .unwrap();
                settled().await;
                assert_eq!(listed().await.unwrap(), vec![key("!b")]);
                tokio::task::spawn_blocking(clear).await.unwrap();
                settled().await;
                assert_eq!(listed().await.unwrap(), vec![]);
            });
    }
}
