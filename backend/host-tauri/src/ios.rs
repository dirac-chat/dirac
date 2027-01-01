//! What iOS does to an app, and what the backend does about it.
//!
//! iOS suspends an app a moment after it leaves the screen and may end it at
//! any time from then on, without a word. So the app asks for a little time
//! when it goes ([`left`]): the accounts go on for a moment, so that what was
//! just written still goes out and a short look at another app interrupts
//! nothing, then their syncs stop, and only then does it say it is done.
//! Suspended in the middle of a request, a sync would find a dead connection
//! on its return and wait for it.
//!
//! The stores need no closing for this: iOS ends a suspended app for the
//! locks it holds only on files in a container several apps share, and the
//! backend's folder is the app's own.
//!
//! A call goes on off the screen: iOS lets an app run that records and plays
//! sound (`UIBackgroundModes` in `Info.ios.plist`), and the call needs its
//! account. So nothing stops while one is on ([`in_call`]), only once it is
//! over.
//!
//! The page has a process of its own, which iOS may end while the app stays:
//! the page is then loaded again ([`page_ended`]).

use std::{
    path::Path,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime},
};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use futures_util::FutureExt;
use objc2::{
    MainThreadMarker, MainThreadOnly as _, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Bool},
};
use objc2_foundation::{
    NSArray, NSBundle, NSError, NSNotificationCenter, NSNotificationName, NSNumber, NSString,
    NSURL, NSURLIsExcludedFromBackupKey,
};
use objc2_ui_kit::{
    UIActivityType, UIActivityViewController, UIApplication,
    UIApplicationDidEnterBackgroundNotification, UIApplicationDidFinishLaunchingNotification,
    UIApplicationDidReceiveMemoryWarningNotification, UIApplicationState,
    UIApplicationWillEnterForegroundNotification, UIBackgroundTaskInvalid, UIPopoverArrowDirection,
    UIViewController,
};
use tauri::{Runtime, Webview};

use crate::process::Process;

/// How long the accounts go on once the app has left the screen. iOS gives an
/// app about 30 seconds in all; the rest is for the syncs to stop.
const GRACE: Duration = Duration::from_secs(12);

/// How long the syncs may take to stop.
const STOP_PATIENCE: Duration = Duration::from_secs(8);

/// What was being written when the syncs stopped gets this long.
const LAST_WRITES: Duration = Duration::from_millis(500);

/// Time held for a session renewal in a call is asked for anew this often.
const HOLD_ANEW: Duration = Duration::from_secs(10);

/// How long what ends a call has to go out.
const CALL_END: Duration = Duration::from_secs(5);

/// How often it is looked whether a call is still on, off the screen.
const CALL_LOOK: Duration = Duration::from_secs(1);

/// Looked again so much later than meant: iOS had suspended the app after all.
const SUSPENDED: Duration = Duration::from_secs(5);

/// The app's stay off the screen, if it is off it.
#[derive(Default)]
struct Away {
    /// Counts the times the app left or came back, so that what one of them
    /// set off does nothing once the next has come.
    turn: u64,
    /// The time asked of iOS, by its number.
    time: Option<usize>,
}

static AWAY: Mutex<Away> = Mutex::new(Away {
    turn: 0,
    time: None,
});

/// Whether the app is off the screen.
static OFF_SCREEN: AtomicBool = AtomicBool::new(false);

/// Whether a call is on.
static IN_CALL: AtomicBool = AtomicBool::new(false);

/// Says whether a call is on: from when its page may record until it hangs up.
pub fn in_call(on: bool) {
    IN_CALL.store(on, Ordering::SeqCst);
}

/// Loads the page again, once it is known whose it is and that its process
/// ended off the screen.
static RELOAD: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);

/// Follows the app off the screen and back from now on. Called on the main
/// thread, as the app is set up.
pub(crate) fn follow(process: Arc<Process>) {
    static FOLLOWING: OnceLock<()> = OnceLock::new();
    if FOLLOWING.set(()).is_err() {
        return;
    }
    let on =
        |name: &NSNotificationName, act: Box<dyn Fn()>| {
            let block = RcBlock::new(move |_| act());
            // SAFETY: the block takes the notification iOS gives it and is called
            // on the thread the notification is posted on, the main one.
            let observer =
                unsafe {
                    NSNotificationCenter::defaultCenter()
                        .addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
                };
            // For as long as the app runs.
            std::mem::forget(observer);
        };
    // SAFETY: names UIKit defines.
    let (launched, leaving, returning, pressure) = unsafe {
        (
            UIApplicationDidFinishLaunchingNotification,
            UIApplicationDidEnterBackgroundNotification,
            UIApplicationWillEnterForegroundNotification,
            UIApplicationDidReceiveMemoryWarningNotification,
        )
    };
    on(launched, {
        let process = process.clone();
        Box::new(move || started_unseen(process.clone()))
    });
    on(leaving, {
        let process = process.clone();
        Box::new(move || left(&process))
    });
    on(returning, {
        let process = process.clone();
        Box::new(move || came_back(&process))
    });
    on(
        pressure,
        Box::new(move || {
            tracing::warn!(memory_left = memory_left(), "iOS is short of memory");
            process.release_under_pressure();
        }),
    );
}

/// How many more megabytes iOS lets the app use before it ends it.
fn memory_left() -> usize {
    unsafe extern "C" {
        safe fn os_proc_available_memory() -> usize;
    }
    os_proc_available_memory() >> 20
}

/// Whether the app is on the screen, or on its way there.
pub(crate) fn on_screen() -> bool {
    !OFF_SCREEN.load(Ordering::SeqCst)
}

/// How long after its launch the app must be on the screen. One that is not
/// was started for a push, and iOS shows it later or never.
const SHOWN_WITHIN: Duration = Duration::from_secs(1);

/// iOS launched the app. For a push it does so without showing it: the
/// accounts then do not sync until it is shown, as after leaving the screen.
/// An app about to be shown is off the screen at first too.
fn started_unseen(process: Arc<Process>) {
    let turn = AWAY.lock().unwrap().turn;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHOWN_WITHIN).await;
        on_main(move |main| {
            let state = UIApplication::sharedApplication(main).applicationState();
            if state != UIApplicationState::Background || AWAY.lock().unwrap().turn != turn {
                return;
            }
            tracing::info!("the app was started without being shown");
            OFF_SCREEN.store(true, Ordering::SeqCst);
            say_in_background(&process, true);
            stop(&process, turn);
            ask_for_time(process.clone());
            tauri::async_runtime::spawn(async move {
                renewals_ended(&process).await;
                give_time_back(Some(turn));
            });
        });
    });
}

/// The app left the screen.
fn left(process: &Arc<Process>) {
    tracing::info!(memory_left = memory_left(), "the app left the screen");
    OFF_SCREEN.store(true, Ordering::SeqCst);
    say_in_background(process, true);
    let turn = {
        let mut away = AWAY.lock().unwrap();
        away.turn += 1;
        away.turn
    };
    ask_for_time(process.clone());
    tauri::async_runtime::spawn(stay(process.clone(), turn));
}

/// The stay off the screen that began with `turn`, until iOS may suspend the
/// app.
async fn stay(process: Arc<Process>, turn: u64) {
    tokio::time::sleep(GRACE).await;
    // To the end of the stay: what iOS is asked for as the call is over can be
    // refused, and a renewal under way keeps the time it has.
    let _renewals = IN_CALL.load(Ordering::SeqCst).then(|| {
        EndsWithIt(tauri::async_runtime::spawn(hold_for_renewals(
            process.clone(),
        )))
    });
    if call_over(&process, turn).await {
        // What iOS gave as the app left can be used up.
        ask_for_time(process.clone());
        tokio::time::sleep(CALL_END).await;
    }
    if !stop(&process, turn) {
        return;
    }
    if let Some(backend) = process.started()
        && !backend.syncs_stopped(STOP_PATIENCE).await
    {
        tracing::warn!("a sync had not stopped as the app was suspended");
    }
    tokio::time::sleep(LAST_WRITES).await;
    renewals_ended(&process).await;
    tracing::info!("the app is ready to be suspended");
    give_time_back(Some(turn));
}

/// A task that is ended when this is dropped.
struct EndsWithIt(tauri::async_runtime::JoinHandle<()>);

impl Drop for EndsWithIt {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Waits while a call is on and the app is off the screen. Says whether there
/// was one that ended there.
async fn call_over(process: &Process, turn: u64) -> bool {
    let away = || AWAY.lock().unwrap().turn == turn;
    if !IN_CALL.load(Ordering::SeqCst) {
        return false;
    }
    tracing::info!("a call goes on off the screen");
    if tested().is_some() {
        give_time_back(Some(turn));
    }
    let mut looked = SystemTime::now();
    while IN_CALL.load(Ordering::SeqCst) && away() {
        tokio::time::sleep(CALL_LOOK).await;
        let now = SystemTime::now();
        if now.duration_since(looked).unwrap_or_default() > SUSPENDED {
            // Its connections are dead: the syncs begin anew.
            tracing::warn!("iOS suspended the app in a call");
            process.pause_now();
            process.came_back();
        }
        looked = now;
    }
    away()
}

/// Holds time of iOS whenever a session renewal is under way in a call off the
/// screen. The call's sound keeps the app running, but a phone call that holds
/// it ends that, and iOS may then suspend the app.
///
/// This makes the danger smaller and does not end it: a renewal can take
/// minutes, on a slow homeserver or a dead connection, and iOS gives an app some
/// 30 seconds in all. In the simulator they do not run out while the call's
/// sound does. Whether they do on a device, and whether asking anew then gives
/// more, is not known: it is asked anew in case, and what is held is given back
/// only for more.
async fn hold_for_renewals(process: Arc<Process>) {
    if tested().as_deref() == Some("unheld") {
        return;
    }
    let Ok(backend) = process.backend().await else {
        return;
    };
    loop {
        backend.renewal_began().await;
        let mut time = Time::asked("renewal").await;
        tracing::info!("a session renewal is under way in a call off the screen");
        loop {
            let waited = tokio::time::timeout(HOLD_ANEW, backend.renewals_ended()).await;
            // Another account's may have begun meanwhile.
            if waited.is_ok() && backend.renewals_ended().now_or_never().is_some() {
                break;
            }
            time.or_keep(Time::asked("renewal").await);
        }
        tracing::info!("no session renewal is under way any more");
    }
}

/// For a test in the simulator of a renewal in a held call: the time from
/// leaving, which would cover it, is given back in the call, and with "unheld"
/// no other is asked for.
fn tested() -> Option<String> {
    if !cfg!(target_abi = "sim") {
        return None;
    }
    std::env::var("DIRAC_TEST_RENEWALS").ok()
}

/// How many seconds iOS gives the app off the screen by its own word, for the
/// log alone: a very large number while it counts none.
fn seconds_left(main: MainThreadMarker) -> u32 {
    // Too large a number becomes the largest one.
    UIApplication::sharedApplication(main).backgroundTimeRemaining() as u32
}

/// Waits for the session renewals under way to be stored, for as long as iOS
/// gives the app time: one the homeserver carried out whose answer was never
/// stored, as iOS ended the suspended app, would leave the session with tokens
/// the homeserver no longer takes.
pub(crate) async fn renewals_ended(process: &Process) {
    if let Some(backend) = process.started() {
        backend.renewals_ended().await;
    }
}

/// Stops the syncs, unless the app has come back since `turn`.
fn stop(process: &Process, turn: u64) -> bool {
    // Held meanwhile, so that a return cannot start them in between.
    let away = AWAY.lock().unwrap();
    if away.turn != turn {
        return false;
    }
    process.pause_now();
    true
}

/// The app is on its way back to the screen.
fn came_back(process: &Arc<Process>) {
    tracing::info!("the app is back on the screen");
    OFF_SCREEN.store(false, Ordering::SeqCst);
    {
        let mut away = AWAY.lock().unwrap();
        away.turn += 1;
        process.came_back();
    }
    give_time_back(None);
    say_in_background(process, false);
    crate::notifier::ios::came_back();
    if let Some(reload) = RELOAD.lock().unwrap().take() {
        reload();
    }
}

/// Tells presence.
fn say_in_background(process: &Process, background: bool) {
    match process.started() {
        Some(backend) => backend.set_in_background(background),
        None => dirac_core::set_in_background(background),
    }
}

/// Asks iOS not to suspend the app yet.
fn ask_for_time(process: Arc<Process>) {
    on_main(move |main| ask_for_time_now(main, process));
}

fn ask_for_time_now(main: MainThreadMarker, process: Arc<Process>) {
    // The app came back before the main thread got to this.
    if on_screen() {
        return;
    }
    // The time is up before the syncs stopped: they are told now, and the
    // time is given back at once, or iOS ends the app.
    let up = RcBlock::new(move || {
        let renewing = || {
            process
                .started()
                .is_some_and(|backend| backend.renewals_ended().now_or_never().is_none())
        };
        if IN_CALL.load(Ordering::SeqCst) {
            // Its sound keeps the app running, but not while a phone call holds it.
            tracing::info!("the time iOS gave is up, in a call");
            if renewing() {
                tracing::warn!("a session renewal was still under way then");
            }
        } else {
            tracing::warn!("iOS gives the app no more time");
            let turn = AWAY.lock().unwrap().turn;
            stop(&process, turn);
            if renewing() {
                tracing::warn!("a session renewal was still under way as the app was suspended");
            }
        }
        give_time_back(None);
    });
    let time = UIApplication::sharedApplication(main)
        .beginBackgroundTaskWithName_expirationHandler(
            Some(&NSString::from_str("leaving")),
            Some(&up),
        );
    // SAFETY: a constant UIKit defines.
    if time == unsafe { UIBackgroundTaskInvalid } {
        tracing::warn!("iOS gives the app no time");
        return;
    }
    tracing::info!(seconds = seconds_left(main), "iOS gives time to leave");
    let before = AWAY.lock().unwrap().time.replace(time);
    if let Some(before) = before {
        UIApplication::sharedApplication(main).endBackgroundTask(before);
    }
}

/// Tells iOS that the app needs no more time: for the stay off the screen
/// that began with `turn`, or whichever it is.
fn give_time_back(turn: Option<u64>) {
    let time = {
        let mut away = AWAY.lock().unwrap();
        if turn.is_some_and(|turn| turn != away.turn) {
            return;
        }
        away.time.take()
    };
    let Some(time) = time else { return };
    on_main(move |main| UIApplication::sharedApplication(main).endBackgroundTask(time));
}

/// Time asked of iOS for one thing the app does off the screen, beside what
/// `AWAY` holds: given back when it is dropped, or when iOS wants it back.
pub(crate) struct Time {
    name: &'static str,
    held: Arc<Mutex<Option<usize>>>,
}

impl Time {
    /// On the main thread; elsewhere, or if iOS gives none, there is none.
    pub(crate) fn ask(name: &'static str) -> Self {
        let held = Arc::new(Mutex::new(None));
        let Some(main) = MainThreadMarker::new() else {
            return Self { name, held };
        };
        let up = RcBlock::new({
            let held = held.clone();
            move || {
                tracing::warn!(name, "iOS gives the app no more time");
                Self::give_back(&held);
            }
        });
        let time = UIApplication::sharedApplication(main)
            .beginBackgroundTaskWithName_expirationHandler(
                Some(&NSString::from_str(name)),
                Some(&up),
            );
        // SAFETY: a constant UIKit defines.
        if time == unsafe { UIBackgroundTaskInvalid } {
            tracing::warn!(name, "iOS gives the app no time");
        } else {
            tracing::info!(name, seconds = seconds_left(main), "iOS gives time");
            *held.lock().unwrap() = Some(time);
        }
        Self { name, held }
    }

    /// `ask` from any thread.
    async fn asked(name: &'static str) -> Self {
        let (answer, asked) = tokio::sync::oneshot::channel();
        on_main(move |_| {
            // Where nobody waits any more, the time comes back and is dropped.
            drop(answer.send(Self::ask(name)));
        });
        asked.await.unwrap_or_else(|_| Self {
            name,
            held: Arc::default(),
        })
    }

    /// Takes the place of what is held, unless iOS refused it.
    fn or_keep(&mut self, new: Self) {
        if new.held.lock().unwrap().is_some() {
            let before = std::mem::replace(self, new);
            Self::give_back(&before.held);
        }
    }

    fn give_back(held: &Mutex<Option<usize>>) {
        let Some(time) = held.lock().unwrap().take() else {
            return;
        };
        on_main(move |main| UIApplication::sharedApplication(main).endBackgroundTask(time));
    }
}

impl Drop for Time {
    fn drop(&mut self) {
        if self.held.lock().unwrap().is_some() {
            tracing::info!(
                name = self.name,
                "the app needs no more time off the screen"
            );
        }
        Self::give_back(&self.held);
    }
}

/// Runs `act` on the main thread: now if this is it.
pub(crate) fn on_main(act: impl FnOnce(MainThreadMarker) + Send + 'static) {
    match MainThreadMarker::new() {
        Some(main) => act(main),
        None => DispatchQueue::main().exec_async(move || {
            act(MainThreadMarker::new().expect("the main queue runs on the main thread"));
        }),
    }
}

/// iOS ended the page's process, which leaves the window blank: loads the
/// page again, at once or, off the screen, where iOS would only end it again,
/// when the app comes back.
pub fn page_ended<R: Runtime>(webview: &Webview<R>) {
    tracing::warn!("iOS ended the page's process");
    let webview = webview.clone();
    let reload = move || {
        if let Err(error) = webview.reload() {
            tracing::error!(%error, "the page could not be loaded again");
        }
    };
    if OFF_SCREEN.load(Ordering::SeqCst) {
        *RELOAD.lock().unwrap() = Some(Box::new(reload));
    } else {
        reload();
    }
}

/// Keeps the folder out of the device's backups: a login restored on another
/// device would be two devices with one set of keys.
pub(crate) fn keep_out_of_backups(folder: &Path) {
    let Some(path) = folder.to_str() else { return };
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), true);
    // SAFETY: the value of this key is a boolean number.
    let set = unsafe {
        url.setResourceValue_forKey_error(
            Some(&NSNumber::new_bool(true)),
            NSURLIsExcludedFromBackupKey,
        )
    };
    if let Err(error) = set {
        tracing::warn!(%error, "the data could not be kept out of backups");
    }
}

/// The browser sheet a sign-in is shown in, while it is up.
struct Sheet(Retained<UIViewController>);

// SAFETY: only touched on the main thread (`on_main`).
unsafe impl Send for Sheet {}

static SHEET: Mutex<Option<Sheet>> = Mutex::new(None);

/// Opens an address in Safari's sheet over the app, for single sign-on: it
/// comes back to the app on a loopback address, which the app only answers
/// while it is on the screen.
pub(crate) fn open_sheet(address: &str) -> Result<(), String> {
    // The sheet takes nothing else, and ends the app for it.
    if !address.starts_with("https://") && !address.starts_with("http://") {
        return Err("not a web address".to_owned());
    }
    let url = NSURL::URLWithString(&NSString::from_str(address)).ok_or("not an address")?;
    let safari = safari_sheet().ok_or("Safari's sheet is not available")?;
    let url = SendUrl(url);
    on_main(move |main| {
        let url = url;
        // SAFETY: `initWithURL:` of `SFSafariViewController`, a view
        // controller, with a web address, on the main thread.
        let sheet: Option<Retained<UIViewController>> = unsafe {
            let sheet: *mut AnyObject = msg_send![safari, alloc];
            Retained::from_raw(msg_send![sheet, initWithURL: &*url.0])
        };
        let (Some(sheet), Some(top)) = (sheet, top_controller(main)) else {
            tracing::error!("there is no window to show the sign-in in");
            return;
        };
        top.presentViewController_animated_completion(&sheet, true, None);
        *SHEET.lock().unwrap() = Some(Sheet(sheet));
    });
    Ok(())
}

/// Closes the sign-in's sheet, if it is still up.
pub(crate) fn close_sheet() {
    on_main(|_| {
        if let Some(Sheet(sheet)) = SHEET.lock().unwrap().take()
            && sheet.presentingViewController().is_some()
        {
            sheet.dismissViewControllerAnimated_completion(true, None);
        }
    });
}

/// An address on its way to the main thread. It never changes.
struct SendUrl(Retained<NSURL>);

// SAFETY: `NSURL` is immutable and safe to use from any thread.
unsafe impl Send for SendUrl {}

/// Shows the system's sheet for the file at `path`: save it among the photos
/// or in Files, or give it to another app. Says whether the user did.
pub(crate) async fn share(path: &Path) -> Result<bool, String> {
    let path = path.to_str().ok_or("the file has no name")?.to_owned();
    let (done, answer) = tokio::sync::oneshot::channel();
    on_main(move |main| {
        let done = Mutex::new(Some(done));
        let finish = move |result: Result<bool, String>| {
            if let Some(done) = done.lock().unwrap().take() {
                let _ = done.send(result);
            }
        };
        let Some(top) = top_controller(main) else {
            return finish(Err("there is no window to ask in".to_owned()));
        };
        let file = NSURL::fileURLWithPath(&NSString::from_str(&path));
        let items = NSArray::from_retained_slice(&[file]);
        // SAFETY: file addresses are items the sheet takes.
        let sheet = unsafe {
            UIActivityViewController::initWithActivityItems_applicationActivities(
                UIActivityViewController::alloc(main),
                Retained::cast_unchecked::<NSArray>(items).as_ref(),
                None,
            )
        };
        let ended = RcBlock::new(
            move |_: *mut UIActivityType, completed: Bool, _: *mut NSArray, error: *mut NSError| {
                // SAFETY: null or an error, for the time of the call.
                finish(match unsafe { error.as_ref() } {
                    Some(error) => Err(error.localizedDescription().to_string()),
                    None => Ok(completed.as_bool()),
                });
            },
        );
        // SAFETY: the sheet copies the block.
        unsafe { sheet.setCompletionWithItemsHandler(RcBlock::as_ptr(&ended)) };
        // On an iPad it is a popover, which needs a place to come from: the
        // middle of the window, as a dialog.
        if let (Some(popover), Some(view)) = (sheet.popoverPresentationController(), top.view()) {
            let mut middle = view.bounds();
            middle.origin.x += middle.size.width / 2.0;
            middle.origin.y += middle.size.height / 2.0;
            middle.size.width = 1.0;
            middle.size.height = 1.0;
            popover.setSourceView(Some(&view));
            popover.setSourceRect(middle);
            popover.setPermittedArrowDirections(UIPopoverArrowDirection::empty());
        }
        top.presentViewController_animated_completion(&sheet, true, None);
    });
    answer.await.map_err(|_| "the sheet went away".to_owned())?
}

/// `SFSafariViewController`, with its framework loaded.
fn safari_sheet() -> Option<&'static AnyClass> {
    let framework = NSBundle::bundleWithPath(&NSString::from_str(
        "/System/Library/Frameworks/SafariServices.framework",
    ))?;
    // SAFETY: a framework of the system's own.
    unsafe { framework.load() }
        .then(|| AnyClass::get(c"SFSafariViewController"))
        .flatten()
}

/// The controller on top of the app's window.
pub(crate) fn top_controller(main: MainThreadMarker) -> Option<Retained<UIViewController>> {
    #[allow(deprecated)]
    let windows = UIApplication::sharedApplication(main).windows();
    let window = windows
        .iter()
        .find(|window| window.isKeyWindow())
        .or_else(|| windows.firstObject())?;
    let mut top = window.rootViewController()?;
    while let Some(over) = top.presentedViewController() {
        top = over;
    }
    Some(top)
}
