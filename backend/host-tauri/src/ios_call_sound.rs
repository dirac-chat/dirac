//! Where the sound of a call goes on iOS and iPadOS.
//!
//! A voice call in a direct chat goes to the earpiece; a call with a picture,
//! and one in a room, to the speaker. iOS does both by the mode of the app's
//! audio session, and in either a connected headset comes first, and a device
//! without an earpiece uses its speaker. The user chooses another place in the
//! system's own list ([`choose`]) or on its call screen; from then on that
//! call's sound stays where they put it.
//!
//! CallKit activates and deactivates the session (`ios_callkit.rs`). Only a
//! call it does not take, whose sound is the app's own, has it from here
//! ([`activate`]).

use std::{
    ptr::NonNull,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use block2::RcBlock;
use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyClass, sel};
use objc2_avf_audio::{
    AVAudioSession, AVAudioSessionCategoryOptions, AVAudioSessionCategoryPlayAndRecord,
    AVAudioSessionModeVideoChat, AVAudioSessionModeVoiceChat, AVAudioSessionPortBuiltInReceiver,
    AVAudioSessionPortBuiltInSpeaker, AVAudioSessionPortHeadphones,
    AVAudioSessionRouteChangeNotification, AVAudioSessionRouteChangeReason,
    AVAudioSessionRouteChangeReasonKey,
};
use objc2_foundation::{
    NSBundle, NSNotification, NSNotificationCenter, NSNumber, NSPoint, NSRect, NSSize, NSString,
};
use objc2_ui_kit::{UIButton, UIControlEvents, UIDevice, UIView};

use crate::{
    call_screen::Sound,
    ios::{on_main, top_controller},
};

/// The place the sound goes to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    /// `earpiece`, `speaker`, `wired` or `bluetooth`, as the page knows them.
    pub kind: &'static str,
    /// A headset's own name.
    pub name: Option<String>,
}

static SOUND: Mutex<Option<Sound>> = Mutex::new(None);

type Told = Box<dyn Fn(Option<Output>) + Send + Sync>;
static TOLD: OnceLock<Told> = OnceLock::new();

/// Who is told whenever the sound goes elsewhere. The first one stays.
pub fn on_output(told: impl Fn(Option<Output>) + Send + Sync + 'static) {
    let _ = TOLD.set(Box::new(told));
}

/// A call is on; `loud` is whether its sound belongs on the speaker.
pub(crate) fn call(main: MainThreadMarker, loud: bool) {
    follow();
    let set = SOUND.lock().unwrap().get_or_insert_default().belongs(loud);
    if let Some(loud) = set {
        set_mode(loud);
    }
    settle(main);
}

/// The call is over.
pub(crate) fn over(main: MainThreadMarker) {
    *SOUND.lock().unwrap() = None;
    settle(main);
}

fn set_mode(loud: bool) {
    // SAFETY: constants of the system's, and the app's one session.
    let set = unsafe {
        let mode = match loud {
            true => AVAudioSessionModeVideoChat,
            false => AVAudioSessionModeVoiceChat,
        };
        let (Some(category), Some(mode)) = (AVAudioSessionCategoryPlayAndRecord, mode) else {
            return;
        };
        AVAudioSession::sharedInstance().setCategory_mode_options_error(
            category,
            mode,
            AVAudioSessionCategoryOptions::AllowBluetoothHFP
                | AVAudioSessionCategoryOptions::AllowBluetoothA2DP,
        )
    };
    if let Err(error) = set {
        tracing::warn!(code = error.code(), loud, "the call's sound was not set up");
    }
}

/// Whether the app activated the session itself.
static OWN_SESSION: AtomicBool = AtomicBool::new(false);

pub(crate) fn own_session() -> bool {
    OWN_SESSION.load(Ordering::SeqCst)
}

/// Activates the session, or ends that, for a call the system did not take
/// and whose sound is the app's own: CallKit does it for all others.
pub(crate) fn activate(on: bool) -> bool {
    // SAFETY: the app's one session.
    let set = unsafe { AVAudioSession::sharedInstance().setActive_error(on) };
    if let Err(error) = &set {
        tracing::warn!(
            code = error.code(),
            on,
            "the call's sound was not activated"
        );
    }
    OWN_SESSION.store(on && set.is_ok(), Ordering::SeqCst);
    set.is_ok()
}

/// Where the sound goes now.
pub fn output() -> Option<Output> {
    // SAFETY: properties of the app's one session, and constants.
    unsafe {
        let route = AVAudioSession::sharedInstance().currentRoute();
        let port = route.outputs().firstObject()?;
        let kind = port.portType();
        let is = |one: Option<&'static NSString>| one.is_some_and(|one| *kind == *one);
        let own = |kind| Output { kind, name: None };
        Some(if is(AVAudioSessionPortBuiltInReceiver) {
            own("earpiece")
        } else if is(AVAudioSessionPortBuiltInSpeaker) {
            own("speaker")
        } else if is(AVAudioSessionPortHeadphones) {
            own("wired")
        } else if kind.to_string().starts_with("Bluetooth") {
            Output {
                kind: "bluetooth",
                name: Some(port.portName().to_string()),
            }
        } else {
            own("wired")
        })
    }
}

/// Follows the sound from the first call on.
fn follow() {
    static FOLLOWING: OnceLock<()> = OnceLock::new();
    if FOLLOWING.set(()).is_err() {
        return;
    }
    let changed = RcBlock::new(|notification: NonNull<NSNotification>| {
        // SAFETY: a notification for as long as the block runs, whose reason
        // is a number.
        let reason = unsafe {
            AVAudioSessionRouteChangeReasonKey.and_then(|key| {
                let info = notification.as_ref().userInfo()?;
                info.objectForKey(key)?
                    .downcast::<NSNumber>()
                    .ok()
                    .map(|number| number.unsignedIntegerValue())
            })
        };
        // The app itself never overrides the output: this is the user's
        // choice, in the system's list or on its call screen.
        let chosen = reason == Some(AVAudioSessionRouteChangeReason::Override.0);
        on_main(move |main| {
            if chosen && let Some(sound) = SOUND.lock().unwrap().as_mut() {
                sound.chosen();
            }
            settle(main);
        });
    });
    // SAFETY: the block takes the notification; posted on any thread.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            AVAudioSessionRouteChangeNotification,
            None,
            None,
            &changed,
        )
    };
    // For as long as the app runs.
    std::mem::forget(observer);
}

/// The screen goes dark at the ear while a call's sound comes from the
/// earpiece, and the page hears where it comes from.
fn settle(main: MainThreadMarker) {
    let on = SOUND.lock().unwrap().is_some();
    let output = on.then(output).flatten();
    let at_ear = output.as_ref().is_some_and(|one| one.kind == "earpiece");
    UIDevice::currentDevice(main).setProximityMonitoringEnabled(at_ear);
    tracing::info!(
        on,
        output = output.as_ref().map(|one| one.kind),
        "the call's sound"
    );
    if let Some(told) = TOLD.get() {
        told(output);
    }
}

/// Opens the system's list of outputs at the page's button, whose place is in
/// points from the page's corner.
///
/// The list belongs to `AVRoutePickerView`, a button of the system's. It is
/// laid over the page's for as long as it takes to press it.
pub fn choose(x: f64, y: f64, width: f64, height: f64) {
    on_main(move |main| {
        let place = NSRect::new(NSPoint::new(x, y), NSSize::new(width, height));
        let picker = top_controller(main)
            .and_then(|top| top.view())
            .and_then(|page| {
                let class = picker_class()?;
                // SAFETY: `initWithFrame:` of a view, on the main thread.
                let picker: Retained<UIView> = unsafe {
                    let picker: *mut UIView = msg_send![class, alloc];
                    Retained::from_raw(msg_send![picker, initWithFrame: place])?
                };
                picker.setAlpha(0.02);
                // The page's button stays the one that is pressed.
                picker.setUserInteractionEnabled(false);
                page.addSubview(&picker);
                Some(picker)
            });
        let Some(picker) = picker else {
            tracing::warn!("the system's list of outputs is not available");
            return;
        };
        let button = picker
            .subviews()
            .iter()
            .find_map(|view| view.downcast::<UIButton>().ok());
        match button {
            Some(button) => button.sendActionsForControlEvents(UIControlEvents::TouchUpInside),
            None => tracing::warn!("the system's output button is not as it was"),
        }
        // The list stands on its own by then.
        // SAFETY: a method of every view, called once on the main thread.
        let _: () = unsafe {
            msg_send![
                &*picker,
                performSelector: sel!(removeFromSuperview),
                withObject: std::ptr::null_mut::<objc2::runtime::AnyObject>(),
                afterDelay: 30.0f64
            ]
        };
    });
}

/// `AVRoutePickerView`, with its framework loaded.
fn picker_class() -> Option<&'static AnyClass> {
    let framework = NSBundle::bundleWithPath(&NSString::from_str(
        "/System/Library/Frameworks/AVKit.framework",
    ))?;
    // SAFETY: a framework of the system's own.
    unsafe { framework.load() }
        .then(|| AnyClass::get(c"AVRoutePickerView"))
        .flatten()
}
