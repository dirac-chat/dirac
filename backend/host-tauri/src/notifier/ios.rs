//! Notifications on an iPhone or iPad.
//!
//! Apple's push service delivers a push to the system, which shows it at
//! once, whether the app runs or not: that there is a message, and nothing
//! of what it says, as the gateway knows nothing of it. The app hears of the
//! push afterwards, if iOS lets it run for a moment; it then has the backend
//! judge it (`Backend::push`), takes away what does not notify by this
//! device's rules or was read elsewhere, and sets the number on its icon. iOS
//! allows that a few times an hour, and not to an app the user swiped away:
//! what cannot be tidied then is when the app opens.
//!
//! So the notifier shows nothing of its own for a message or an invitation,
//! but for a verification request, which only wakes the app. And as a push
//! shows without asking the app, an account that is not to notify here has no
//! pusher at all: the switches are part of what this module hands the backend
//! (`Backend::set_push_token`).

use std::{
    path::PathBuf,
    ptr::NonNull,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use block2::{DynBlock, RcBlock};
use dirac_core::push::PushOutcome;
use dirac_protocol::push::{PushPlatform, SetPushTokenParams};
use objc2::{
    AnyThread, define_class, ffi, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Bool, Imp, NSObject, NSObjectProtocol, ProtocolObject, Sel},
    sel,
};
use objc2_foundation::{
    NSArray, NSBundle, NSData, NSDictionary, NSError, NSJSONSerialization, NSJSONWritingOptions,
    NSString, NSURL,
};
use objc2_ui_kit::{
    UIApplication, UIApplicationOpenNotificationSettingsURLString, UIBackgroundFetchResult,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use serde::Serialize;
use tokio::sync::oneshot;

use super::{
    BoxFuture, Close, Notifier, Output, Settings, Shown, Trigger,
    apns::{self, Carried, Whose},
};
use crate::process;

/// How long the app takes over one push at most, of the 30 seconds iOS gives
/// it.
const PUSH_BUDGET: Duration = Duration::from_secs(22);

/// When a push is answered at the latest, whatever still waits: iOS may end
/// an app that has not answered in time.
const ANSWERED_WITHIN: Duration = Duration::from_secs(26);

/// How long a push that arrives while the app is on screen waits for its
/// message to be judged before it shows.
const JUDGED_WITHIN: Duration = Duration::from_secs(4);

/// When it shows at the latest, whatever still waits.
const SHOWN_AFTER: Duration = Duration::from_secs(8);

/// How long a tap waits to learn whether its room is an invitation.
const ROOM_KNOWN_WITHIN: Duration = Duration::from_secs(3);

/// What iOS answers a copy that is not signed for Apple's push service
/// ("no valid aps-environment entitlement string found for application").
const NO_ENTITLEMENT: isize = 3000;

/// iOS takes notifications away after it answered that it will.
const TAKEN_AWAY_WITHIN: Duration = Duration::from_millis(300);

/// Starts the notifier on the process's backend, and hears from iOS from now
/// on. Called once, on the main thread, before iOS launches the app: a tap
/// that starts it is told right then. `tapped` nudges the page to take a tap.
pub fn start(tapped: impl Fn() + Send + Sync + 'static) {
    let Some(process) = process::current() else {
        tracing::warn!("notifications have no backend to follow");
        return;
    };
    let dir: PathBuf = process.root().to_path_buf();
    let notifier = Notifier::new(Arc::new(Ios), Trigger::Native, Some(dir));
    if !Arc::ptr_eq(&super::install(notifier.clone()), &notifier) {
        return;
    }
    let _ = TAPPED.set(Box::new(tapped));
    notifier.start(super::process_connect());
    hear_pushes();
    let delegate = Delegate::new();
    center().setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The center holds it weakly: it stays for as long as the app runs.
    std::mem::forget(delegate);
    came_back();
}

fn center() -> Retained<UNUserNotificationCenter> {
    UNUserNotificationCenter::currentNotificationCenter()
}

/// What decides the account's pushers: whether iOS lets the app notify, and
/// the token Apple gave it.
#[derive(Default)]
struct Registration {
    /// None until iOS said.
    allowed: Option<bool>,
    /// Whether an account is signed in; None until the backend said.
    signed_in: Option<bool>,
    /// Whether pushes were asked of iOS (or refused) last, in this run.
    asked: Option<bool>,
    token: Option<String>,
    /// What the backend was given last.
    given: Option<SetPushTokenParams>,
    /// iOS said that this copy is not signed for Apple's push service.
    unsigned: bool,
}

static REGISTRATION: Mutex<Registration> = Mutex::new(Registration {
    allowed: None,
    signed_in: None,
    asked: None,
    token: None,
    given: None,
    unsigned: false,
});

/// The app starts or is on its way back to the screen: the user may have
/// changed what it may do in the system's settings, and pushes the number on
/// its icon.
pub(crate) fn came_back() {
    tauri::async_runtime::spawn(async {
        look().await;
        if let Some(notifier) = super::get() {
            notifier.show_count_again();
        }
    });
}

/// Learns whether the app may notify, and asks Apple for its token if so.
async fn look() -> Permission {
    let permission = permission().await;
    {
        let mut registration = REGISTRATION.lock().unwrap();
        registration.allowed = Some(permission == Permission::Granted);
        // The token can change with a restore or an update of the system:
        // asked for at each start, as Apple wants it.
        registration.asked = None;
    }
    settings_changed().await;
    permission
}

/// Has iOS take pushes for the app, or none: at once when nothing is to
/// show any more, also while the homeservers cannot be told.
fn ask_for_pushes(enabled: bool) {
    let wanted = {
        let mut registration = REGISTRATION.lock().unwrap();
        let Some(allowed) = registration.allowed else {
            return;
        };
        let wanted = allowed && enabled && registration.signed_in != Some(false);
        if registration.asked.replace(wanted) == Some(wanted) {
            return;
        }
        if !wanted {
            registration.token = None;
        }
        wanted
    };
    crate::ios::on_main(move |main| {
        let app = UIApplication::sharedApplication(main);
        if wanted {
            app.registerForRemoteNotifications();
        } else {
            app.unregisterForRemoteNotifications();
        }
    });
}

/// Gives the backend the token for the accounts' pushers, or takes it away,
/// as the permission and the device's switches say now.
pub async fn settings_changed() {
    static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _turn = TURN.lock().await;
    let (Some(notifier), Some(app_id)) = (super::get(), app_id()) else {
        return;
    };
    let settings = notifier.settings();
    ask_for_pushes(settings.enabled);
    let Some(process) = process::current() else {
        return;
    };
    let backend = match process.backend().await {
        Ok(backend) => backend,
        Err(error) => {
            tracing::error!(%error, "the push token could not be set");
            return;
        }
    };
    // Until Apple gives this run its token, which it does not without a
    // network, the one of an earlier run: what else changed holds at once.
    let kept = backend
        .push_token()
        .filter(|kept| {
            kept.platform == PushPlatform::Apns
                && kept.app_id == app_id
                && kept.sandbox == sandbox()
        })
        .and_then(|kept| kept.token);
    let params = {
        let registration = REGISTRATION.lock().unwrap();
        let token = match registration.allowed {
            None => return,
            Some(true) if settings.enabled => match registration.token.clone().or(kept) {
                Some(token) => Some(token),
                // On its way.
                None => return,
            },
            Some(_) => None,
        };
        SetPushTokenParams {
            platform: PushPlatform::Apns,
            app_id,
            token,
            gateway: test_gateway(),
            sandbox: sandbox(),
            silent: !settings.sound,
            quiet: notifier.quiet(),
        }
    };
    if REGISTRATION.lock().unwrap().given.as_ref() == Some(&params) {
        return;
    }
    match backend.set_push_token(params.clone()).await {
        Ok(()) => REGISTRATION.lock().unwrap().given = Some(params),
        Err(error) => {
            tracing::error!(error = %error.message, "the push token could not be set");
        }
    }
}

/// The ID the pushers of this bundle name.
fn app_id() -> Option<String> {
    let bundle = NSBundle::mainBundle().bundleIdentifier()?;
    apns::app_id(&bundle.to_string())
}

/// Whether this app's tokens are of Apple's sandbox.
fn sandbox() -> bool {
    static SANDBOX: OnceLock<bool> = OnceLock::new();
    *SANDBOX.get_or_init(|| {
        cfg!(target_abi = "sim")
            || NSBundle::mainBundle()
                .pathForResource_ofType(
                    Some(&NSString::from_str("embedded")),
                    Some(&NSString::from_str("mobileprovision")),
                )
                .and_then(|path| std::fs::read(path.to_string()).ok())
                .is_some_and(|profile| apns::in_sandbox(&profile))
    })
}

/// The gateway a test build was built for; the backend of a shipped build
/// takes none but Dirac's.
fn test_gateway() -> Option<String> {
    option_env!("DIRAC_TEST_PUSH_URL")
        .filter(|_| cfg!(debug_assertions))
        .map(str::to_owned)
}

/// What iOS lets the app do, as the page names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Permission {
    Granted,
    Denied,
    /// iOS asks the user the first time the app wants to notify.
    Prompt,
}

/// What Settings shows of the system's side.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    permission: Permission,
    enabled: bool,
    blocked: Vec<String>,
    /// This copy cannot be pushed to, whatever the user allows: its
    /// signature or its bundle ID does not give it Apple's push service.
    no_push_service: bool,
}

pub async fn state() -> State {
    let permission = if app_id().is_some() {
        permission().await
    } else {
        // Nothing would come of asking: this copy has no push service.
        Permission::Granted
    };
    State {
        permission,
        enabled: permission != Permission::Denied,
        blocked: Vec::new(),
        no_push_service: app_id().is_none() || REGISTRATION.lock().unwrap().unsigned,
    }
}

async fn permission() -> Permission {
    let (say, said) = oneshot::channel();
    {
        let say = Mutex::new(Some(say));
        let answer = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: iOS hands the block its settings for the call.
            let status = unsafe { settings.as_ref() }.authorizationStatus();
            let permission = match status {
                UNAuthorizationStatus::NotDetermined => Permission::Prompt,
                UNAuthorizationStatus::Denied => Permission::Denied,
                _ => Permission::Granted,
            };
            if let Some(say) = say.lock().unwrap().take() {
                let _ = say.send(permission);
            }
        });
        center().getNotificationSettingsWithCompletionHandler(&answer);
    }
    said.await.unwrap_or(Permission::Denied)
}

/// Asks the user; iOS does so once, and answers for them from then on.
pub async fn request_permission() -> Permission {
    let (say, said) = oneshot::channel();
    {
        let say = Mutex::new(Some(say));
        let answer = RcBlock::new(move |_granted: Bool, error: *mut NSError| {
            // SAFETY: null or an error, for the time of the call.
            if let Some(error) = unsafe { error.as_ref() } {
                tracing::warn!(%error, "iOS did not ask whether the app may notify");
            }
            if let Some(say) = say.lock().unwrap().take() {
                let _ = say.send(());
            }
        });
        center().requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert
                | UNAuthorizationOptions::Sound
                | UNAuthorizationOptions::Badge,
            &answer,
        );
    }
    let _ = said.await;
    look().await
}

/// Opens the system's settings at the app's notifications.
pub fn open_settings() {
    crate::ios::on_main(|main| {
        // SAFETY: a constant UIKit defines.
        let address = unsafe { UIApplicationOpenNotificationSettingsURLString };
        let Some(url) = NSURL::URLWithString(address) else {
            return;
        };
        // SAFETY: no options, and nothing to call after it.
        unsafe {
            UIApplication::sharedApplication(main).openURL_options_completionHandler(
                &url,
                &NSDictionary::new(),
                None,
            );
        }
    });
}

/// Nudges the page to take a tap.
static TAPPED: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// The notification the user tapped last, until the page takes it.
static TAP: Mutex<Option<Carried>> = Mutex::new(None);

/// Where a tap leads, as the page takes it.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tap {
    account: String,
    opens: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    event_id: Option<String>,
}

/// The notification the user tapped last, once. One of an account that is
/// gone opens the app and nothing else.
pub async fn take_tap() -> Option<Tap> {
    let tapped = TAP.lock().unwrap().take()?;
    if let Some(account) = tapped.account {
        return Some(Tap {
            account,
            opens: "verification",
            room_id: None,
            event_id: None,
        });
    }
    let Whose::Account(account) = whose(&tapped).await else {
        return None;
    };
    let invited = match &tapped.room_id {
        Some(room) => is_invited(&account, room).await,
        None => false,
    };
    Some(if invited {
        Tap {
            account,
            opens: "invites",
            room_id: None,
            event_id: None,
        }
    } else {
        Tap {
            account,
            opens: "room",
            room_id: tapped.room_id,
            event_id: tapped.event_id,
        }
    })
}

/// Whether the room is an invitation; one the account does not know yet is
/// waited for, as an invitation that just came is.
async fn is_invited(account: &str, room: &str) -> bool {
    let Some(notifier) = super::get() else {
        return false;
    };
    let until = Instant::now() + ROOM_KNOWN_WITHIN;
    loop {
        if let Some(invited) = notifier.is_invited(account, room) {
            return invited;
        }
        if Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Whose notification it is, by the tag its push carries.
async fn whose(carried: &Carried) -> Whose {
    if let Some(account) = &carried.account {
        return Whose::Account(account.clone());
    }
    let Some(tag) = &carried.tag else {
        return Whose::Nobody;
    };
    let Some(process) = process::current() else {
        return Whose::Unknown;
    };
    match process.backend().await {
        Ok(backend) => match backend.account_of_push(tag).await {
            Ok(Some(account)) => Whose::Account(account),
            Ok(None) => Whose::Nobody,
            Err(_) => Whose::Unknown,
        },
        Err(_) => Whose::Unknown,
    }
}

/// Has the backend judge a push, within `budget`, and takes away what is not
/// to be shown. Says what it came to.
async fn judge(carried: &Carried, budget: Duration) -> Option<PushOutcome> {
    let until = Instant::now() + budget;
    let push = carried.push()?;
    let process = process::current()?;
    let backend = match tokio::time::timeout(budget, process.backend()).await {
        Ok(Ok(backend)) => backend,
        _ => return None,
    };
    let left = until.saturating_duration_since(Instant::now());
    let outcome = backend.push_within(push, left).await;
    tracing::info!(?outcome, "a push was handled");
    Some(outcome)
}

/// Whether a push that was judged `outcome` shows, or goes on showing.
async fn stays(carried: &Carried, whose: &Whose, outcome: Option<&PushOutcome>) -> bool {
    let (Some(notifier), Whose::Account(account)) = (super::get(), whose) else {
        return *whose != Whose::Nobody;
    };
    match (outcome, &carried.event_id) {
        // Told already, by the sync or an earlier push; or not to notify.
        (Some(PushOutcome::Nothing), Some(event)) => notifier.was_told(account, event),
        _ => true,
    }
}

/// iOS woke the app for a push. Says whether there was anything new.
async fn woken(carried: Carried) -> bool {
    let until = Instant::now() + PUSH_BUDGET;
    let outcome = judge(&carried, PUSH_BUDGET).await;
    let whose = whose(&carried).await;
    if !stays(&carried, &whose, outcome.as_ref()).await {
        match (&whose, &carried.room_id, &carried.event_id) {
            (Whose::Account(account), Some(room), Some(event)) => {
                if let Some(notifier) = super::get() {
                    notifier.take_down(account, room, event).await;
                }
            }
            // Of an account no longer here: any close takes it away.
            _ => {
                let nobodys = Close::Rooms {
                    account: String::new(),
                    room_ids: Vec::new(),
                };
                let _ = Ios.close(&nobodys).await;
            }
        }
    }
    if let (Whose::Account(account), Some(count), Some(notifier)) =
        (&whose, carried.unread, super::get())
        && !crate::ios::on_screen()
    {
        notifier.counted(account, u32::try_from(count).unwrap_or(u32::MAX));
    }
    // The message is then there when the app opens, as on Android.
    if outcome == Some(PushOutcome::Notified)
        && let (Some(tag), Some(process)) = (carried.tag, process::current())
        && let Some(backend) = process.started()
    {
        let left = until.saturating_duration_since(Instant::now());
        let synced = backend.sync_briefly_within(tag, left).await;
        tracing::info!(outcome = ?synced, "a brief sync after a push");
    }
    tokio::time::sleep(TAKEN_AWAY_WITHIN).await;
    outcome.is_some_and(|outcome| process::handled(&outcome))
}

/// The dictionary a notification carries.
fn carried(info: &NSDictionary) -> Carried {
    let info: &AnyObject = info.as_ref();
    // SAFETY: asked first whether it can be written as JSON.
    let json = unsafe {
        if !NSJSONSerialization::isValidJSONObject(info) {
            return Carried::default();
        }
        NSJSONSerialization::dataWithJSONObject_options_error(info, NSJSONWritingOptions::empty())
    };
    json.map(|json| Carried::read(&json.to_vec()))
        .unwrap_or_default()
}

fn carried_by(notification: &UNNotification) -> Carried {
    carried(&notification.request().content().userInfo())
}

/// A block iOS wants called once, from any thread.
struct Answer<T: ?Sized>(RcBlock<T>);

// SAFETY: the completion handlers of the notification center and of a
// background push may be called on any thread; each is called once.
unsafe impl<T: ?Sized> Send for Answer<T> {}

define_class!(
    // SAFETY: NSObject has no requirements of its subclasses, and the class
    // has no `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "DiracNotifications"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        /// A push arrives while the app is on screen: iOS shows it only if
        /// the app says so.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            notification: &UNNotification,
            answer: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let carried = carried_by(notification);
            let answer = Answer(answer.copy());
            tauri::async_runtime::spawn(async move {
                let answer = answer;
                let mut options = UNNotificationPresentationOptions::empty();
                let shows = tokio::time::timeout(SHOWN_AFTER, shows_over_the_app(&carried));
                if shows.await.unwrap_or(true) {
                    options = UNNotificationPresentationOptions::Banner
                        | UNNotificationPresentationOptions::List
                        | UNNotificationPresentationOptions::Sound;
                }
                crate::ios::on_main(move |_| {
                    let answer = answer;
                    answer.0.call((options,));
                });
            });
        }

        /// The user tapped a notification, perhaps one that starts the app.
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            answer: &DynBlock<dyn Fn()>,
        ) {
            let tapped = carried_by(&response.notification());
            if tapped != Carried::default() {
                *TAP.lock().unwrap() = Some(tapped);
                if let Some(nudge) = TAPPED.get() {
                    nudge();
                }
            }
            answer.call(());
        }
    }
);

impl Delegate {
    fn new() -> Retained<Self> {
        // SAFETY: `init` of an NSObject.
        unsafe { msg_send![Self::alloc(), init] }
    }
}

async fn shows_over_the_app(carried: &Carried) -> bool {
    // The app's own: a verification request, or a test.
    if carried.tag.is_none() {
        return true;
    }
    let whose = whose(carried).await;
    let (Some(notifier), Whose::Account(account)) = (super::get(), &whose) else {
        return whose == Whose::Unknown;
    };
    let room = carried.room_id.as_deref();
    if !notifier.may_show_over_the_app(account, room) {
        return false;
    }
    let outcome = judge(carried, JUDGED_WITHIN).await;
    stays(carried, &whose, outcome.as_ref()).await
        // The user may have opened the room meanwhile.
        && notifier.may_show_over_the_app(account, room)
}

/// Adds to the app's delegate, which tao made, what iOS calls for the token
/// and for a push the app may run for. Before iOS asks the delegate what it
/// can do, which it does as the app launches.
fn hear_pushes() {
    extern "C-unwind" fn registered(_: &AnyObject, _: Sel, _app: &UIApplication, token: &NSData) {
        let token = apns::token_text(&token.to_vec());
        tracing::info!("Apple gave the app a push token");
        {
            let mut registration = REGISTRATION.lock().unwrap();
            registration.token = Some(token);
            registration.unsigned = false;
        }
        tauri::async_runtime::spawn(settings_changed());
    }

    extern "C-unwind" fn refused(_: &AnyObject, _: Sel, _app: &UIApplication, error: &NSError) {
        // An earlier token goes on: one that is no longer good is taken off
        // the homeserver by the gateway.
        tracing::warn!(%error, "Apple gave the app no push token");
        // Any other refusal, as without a network, may be over next time.
        if error.code() == NO_ENTITLEMENT {
            REGISTRATION.lock().unwrap().unsigned = true;
        }
    }

    extern "C-unwind" fn received(
        _: &AnyObject,
        _: Sel,
        _app: &UIApplication,
        info: &NSDictionary,
        answer: &DynBlock<dyn Fn(UIBackgroundFetchResult)>,
    ) {
        let carried = carried(info);
        let answer = Answer(answer.copy());
        // A push can be what has the session renewed, as its token ran out
        // while the app was suspended. The renewal goes on past the push's
        // own time, and iOS may suspend the app once it has its answer.
        let time = crate::ios::Time::ask("push");
        tauri::async_runtime::spawn(async move {
            let answer = answer;
            let new = tokio::time::timeout(ANSWERED_WITHIN, woken(carried)).await;
            let result = if new.unwrap_or(false) {
                UIBackgroundFetchResult::NewData
            } else {
                UIBackgroundFetchResult::Failed
            };
            crate::ios::on_main(move |_| {
                let answer = answer;
                answer.0.call((result,));
            });
            if let Some(process) = process::current() {
                crate::ios::renewals_ended(&process).await;
            }
            drop(time);
        });
    }

    let Some(class) = AnyClass::get(c"AppDelegate") else {
        tracing::error!("the app's delegate is not there: no pushes reach the app");
        return;
    };
    let add = |name: Sel, act: Imp, types: &std::ffi::CStr| {
        // SAFETY: each function takes what the method of its name is given,
        // as `types` says; the class has none of these methods yet.
        let added = unsafe {
            ffi::class_addMethod(
                std::ptr::from_ref(class).cast_mut(),
                name,
                act,
                types.as_ptr(),
            )
        };
        if !added.as_bool() {
            tracing::error!(%name, "the app's delegate has its own");
        }
    };
    // SAFETY: only the pointers' types change; Objective-C calls each with the
    // arguments its selector has.
    unsafe {
        add(
            sel!(application:didRegisterForRemoteNotificationsWithDeviceToken:),
            std::mem::transmute::<
                extern "C-unwind" fn(&AnyObject, Sel, &UIApplication, &NSData),
                Imp,
            >(registered),
            c"v@:@@",
        );
        add(
            sel!(application:didFailToRegisterForRemoteNotificationsWithError:),
            std::mem::transmute::<
                extern "C-unwind" fn(&AnyObject, Sel, &UIApplication, &NSError),
                Imp,
            >(refused),
            c"v@:@@",
        );
        add(
            sel!(application:didReceiveRemoteNotification:fetchCompletionHandler:),
            std::mem::transmute::<
                extern "C-unwind" fn(
                    &AnyObject,
                    Sel,
                    &UIApplication,
                    &NSDictionary,
                    &DynBlock<dyn Fn(UIBackgroundFetchResult)>,
                ),
                Imp,
            >(received),
            c"v@:@@@?",
        );
    }
}

/// A notification iOS lists.
struct Delivered {
    identifier: String,
    carried: Carried,
    at: u64,
}

async fn delivered() -> Vec<Delivered> {
    let (say, said) = oneshot::channel();
    {
        let say = Mutex::new(Some(say));
        let answer = RcBlock::new(move |listed: NonNull<NSArray<UNNotification>>| {
            // SAFETY: iOS hands the block its list for the call.
            let listed = unsafe { listed.as_ref() };
            let listed = listed
                .iter()
                .map(|one| Delivered {
                    identifier: one.request().identifier().to_string(),
                    carried: carried_by(&one),
                    at: (one.date().timeIntervalSince1970() * 1000.0) as u64,
                })
                .collect();
            if let Some(say) = say.lock().unwrap().take() {
                let _ = say.send(listed);
            }
        });
        center().getDeliveredNotificationsWithCompletionHandler(&answer);
    }
    said.await.unwrap_or_default()
}

/// iOS's notification center.
pub struct Ios;

impl Output for Ios {
    fn show<'a>(
        &'a self,
        shown: &'a Shown,
        settings: Settings,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let (identifier, title, text, account) = match shown {
                // iOS shows its push.
                Shown::Message { .. } | Shown::Invites { .. } => return Ok(()),
                // The page rings.
                Shown::Call { .. } => return Ok(()),
                Shown::SignIn {
                    account, request, ..
                } => (
                    sign_in_identifier(account),
                    request.title().to_owned(),
                    request.text(),
                    Some(account),
                ),
                Shown::Test => (
                    "test".to_owned(),
                    String::new(),
                    "Test notification received.".to_owned(),
                    None,
                ),
            };
            if permission().await != Permission::Granted {
                return Err("the app may not post notifications".to_owned());
            }
            post(&identifier, &title, &text, account, settings.sound).await
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut going = Vec::new();
            for one in delivered().await {
                let whose = whose(&one.carried).await;
                if apns::goes(close, &one.carried, &whose, one.at) {
                    going.push(one.identifier);
                }
            }
            if !going.is_empty() {
                tracing::info!(count = going.len(), "notifications go");
                let going: Vec<_> = going.iter().map(|one| NSString::from_str(one)).collect();
                center().removeDeliveredNotificationsWithIdentifiers(
                    &NSArray::from_retained_slice(&going),
                );
            }
            Ok(())
        })
    }

    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        // None says what a message does.
        Box::pin(async { Ok(()) })
    }

    fn in_front(&self) -> bool {
        crate::ios::on_screen()
    }

    fn shows_pushes(&self) -> bool {
        true
    }

    fn signed_in(&self, any: bool) {
        if REGISTRATION.lock().unwrap().signed_in.replace(any) != Some(any) {
            tauri::async_runtime::spawn(settings_changed());
        }
    }

    fn badge(&self, count: u32) {
        center().setBadgeCount_withCompletionHandler(count as isize, None);
    }
}

fn sign_in_identifier(account: &str) -> String {
    format!("sign-in {account}")
}

/// Shows a notification of the app's own, in place of one of the same
/// `identifier`.
async fn post(
    identifier: &str,
    title: &str,
    text: &str,
    account: Option<&String>,
    sound: bool,
) -> Result<(), String> {
    let (say, said) = oneshot::channel();
    {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(text));
        if sound {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        if let Some(account) = account {
            let info = NSDictionary::from_retained_objects(
                &[&*NSString::from_str("account")],
                &[NSString::from_str(account)],
            );
            // SAFETY: a dictionary of strings, as a property list allows.
            unsafe {
                content.setUserInfo(Retained::cast_unchecked::<NSDictionary>(info).as_ref());
            }
        }
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(identifier),
            &content,
            None,
        );
        let say = Mutex::new(Some(say));
        let answer = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: null or an error, for the time of the call.
            let taken = match unsafe { error.as_ref() } {
                None => Ok(()),
                Some(error) => Err(error.localizedDescription().to_string()),
            };
            if let Some(say) = say.lock().unwrap().take() {
                let _ = say.send(taken);
            }
        });
        center().addNotificationRequest_withCompletionHandler(&request, Some(&answer));
    }
    said.await.map_err(|_| "iOS did not answer".to_owned())?
}
