//! The system's call screen on iOS and iPadOS (CallKit).
//!
//! The page runs a call; iOS shows it in its status, on the lock screen and to
//! a headset, lets the user mute and end it there, and holds it for a phone
//! call. A ring that comes while Dirac is not in front is shown by iOS as a
//! phone call's is ([`ring`]); in front, the page's card shows it. What both
//! sides tell each other is decided in `call_screen.rs`.
//!
//! This is the one place that talks to CallKit: an app has one provider. None
//! of its calls enters the system's list of recent calls.
//!
//! CallKit gives a call its sound: it activates the app's audio session once
//! the call is answered or started, and takes it away for a phone call.

use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchTime};
use objc2::{
    AnyThread as _, MainThreadMarker, Message as _, define_class, msg_send,
    rc::Retained,
    runtime::{NSObject, NSObjectProtocol, ProtocolObject},
};
use objc2_avf_audio::AVAudioSession;
use objc2_call_kit::{
    CXAction, CXAnswerCallAction, CXCallAction, CXCallController, CXCallEndedReason, CXCallUpdate,
    CXEndCallAction, CXHandle, CXHandleType, CXProvider, CXProviderConfiguration,
    CXProviderDelegate, CXSetHeldCallAction, CXSetMutedCallAction, CXStartCallAction,
};
use objc2_foundation::{NSError, NSString, NSUUID};
use objc2_ui_kit::{UIApplication, UIApplicationState};

pub use crate::call_screen::{Asked, Over, Shown};
use crate::{
    call_screen::{Act, Calls},
    ios::on_main,
    ios_call_sound,
};

/// Whether calls are shown by the system at all. An app for a store where
/// CallKit is not allowed has to answer `false` here.
fn allowed() -> bool {
    true
}

static CALLS: Mutex<Option<Calls>> = Mutex::new(None);

fn calls<T>(act: impl FnOnce(&mut Calls) -> T) -> T {
    let mut calls = CALLS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    act(calls.get_or_insert_default())
}

type Told<T> = OnceLock<Box<dyn Fn(&str, T) + Send + Sync>>;
type Does = OnceLock<Box<dyn Fn(&'static str) -> bool + Send + Sync>>;
static OWN_CALL: Does = OnceLock::new();
static HUSH: OnceLock<Box<dyn Fn(&'static str, bool) + Send + Sync>> = OnceLock::new();
static CALL_TOLD: Told<Asked> = OnceLock::new();
static RING_TOLD: Told<bool> = OnceLock::new();
static SOUND_TOLD: OnceLock<Box<dyn Fn(bool) + Send + Sync>> = OnceLock::new();

/// Who is told what the user asked of a call on the system's side: its end, a
/// mute or a hold. Called on the main thread with the call's ID. The first
/// one stays.
pub fn on_call(told: impl Fn(&str, Asked) + Send + Sync + 'static) {
    let _ = CALL_TOLD.set(Box::new(told));
}

/// Who does by itself what is asked of a call, by its [`Asked::word`], and says
/// whether it did: a call that does not run in the page, which iOS stops off
/// the screen. Then nobody is told ([`on_call`]). Called on the main thread.
/// The first one stays.
pub fn on_own_call(does: impl Fn(&'static str) -> bool + Send + Sync + 'static) {
    let _ = OWN_CALL.set(Box::new(does));
}

/// Who keeps such a call silent and dark, by what is asked of it, until it has
/// done that: from `true` to `false`, on any thread. The first one stays.
pub fn on_own_hush(hush: impl Fn(&'static str, bool) + Send + Sync + 'static) {
    let _ = HUSH.set(Box::new(hush));
}

/// That call is over: the user hung up, or the others ended it.
#[cfg(feature = "own-calls")]
pub(crate) fn own_call_over(by_user: bool) {
    on_main(move |_| {
        if let Some(id) = calls(|calls| calls.page_call()) {
            over(
                id.clone(),
                if by_user { Over::Ended } else { Over::ByOthers },
            );
            calls(|calls| calls.ended(&id));
        }
    });
}

/// Whether the user is muted in that call, by whoever sends their sound; None
/// once nobody does. The system shows this and not the page's word.
#[cfg(feature = "own-calls")]
pub(crate) fn own_call_muted(muted: Option<bool>) {
    on_main(move |main| {
        if let Some((id, act)) = calls(|calls| calls.muted(muted)) {
            perform(main, &id, act);
        }
    });
}

/// Who is told that a ring was answered there, or declined (`false`), in the
/// same way. An answered one joins with the microphone on and the camera off.
pub fn on_ring(told: impl Fn(&str, bool) + Send + Sync + 'static) {
    let _ = RING_TOLD.set(Box::new(told));
}

/// Who is told that the app's audio session is active from now on, or no more:
/// whoever plays and records may do so only in between. The first one stays.
pub fn on_sound(told: impl Fn(bool) + Send + Sync + 'static) {
    let _ = SOUND_TOLD.set(Box::new(told));
}

fn tell_sound(active: bool) {
    if let Some(told) = SOUND_TOLD.get() {
        told(active);
    }
}

/// Activates the session for a call the system does not take, if its sound is
/// the app's own.
fn sound_by_ourselves() {
    if SOUND_TOLD.get().is_some() && ios_call_sound::activate(true) {
        tell_sound(true);
    }
}

/// Only on the main thread: elsewhere an own call would not do it.
fn tell(_: MainThreadMarker, id: &str, asked: Asked) {
    tracing::info!(?asked, "asked for on the system's call screen");
    match asked {
        Asked::Answer | Asked::Decline => {
            if let Some(told) = RING_TOLD.get() {
                told(id, asked == Asked::Answer);
            }
        }
        Asked::End | Asked::Mute(_) | Asked::Hold(_) => {
            let done = asked
                .word()
                .is_some_and(|word| OWN_CALL.get().is_some_and(|does| does(word)));
            if let Some(told) = CALL_TOLD.get().filter(|_| !done) {
                told(id, asked);
            }
        }
    }
}

/// Lets the system show the ring `id`, in the account and room `place`
/// ([`place`]), if Dirac is not in front. Says whether it does; if not, nothing
/// was shown. Works before the page has loaded. The page's call in that place
/// is the ring's answer, and the ring is that call from then on.
pub async fn ring(id: String, place: String, name: String, video: bool) -> bool {
    if !allowed() {
        return false;
    }
    let (answer, answered) = tokio::sync::oneshot::channel();
    on_main(move |main| {
        // Dropped without an answer: nothing is shown.
        if UIApplication::sharedApplication(main).applicationState() == UIApplicationState::Active {
            return;
        }
        let number = NSUUID::new();
        if !calls(|calls| calls.ring(&id, &place, &number.UUIDString().to_string())) {
            return;
        }
        let answer = Mutex::new(Some(answer));
        let ours = number.UUIDString().to_string();
        let done = on_answer(move |main, error| {
            ring_settled(main, &ours, error);
            if let Some(answer) = answer.lock().unwrap().take() {
                let _ = answer.send(error.is_none());
            }
        });
        let update = describe(&name, video);
        // SAFETY: an own number, an own update, and a block that takes what
        // CallKit gives it.
        with_provider(main, |provider| unsafe {
            provider.reportNewIncomingCallWithUUID_update_completion(&number, &update, &done);
        });
    });
    answered.await.unwrap_or(false)
}

/// The system has said whether it shows the ring `number`.
fn ring_settled(main: MainThreadMarker, number: &str, refused: Option<isize>) {
    if let Some(code) = refused {
        // Do Not Disturb, for one.
        tracing::info!(code, "the system does not show the ring");
        // Answered on the page's card meanwhile, it is a call like any other
        // that the system does not take.
        let (alone, goes_on) = calls(|calls| {
            let alone = calls.id(number).is_some_and(|id| calls.is_refused(&id));
            (alone, calls.ring_refused(number))
        });
        if let Some((id, hold)) = goes_on {
            if let Some(hold) = hold {
                tell(main, &id, hold);
            }
            // The user may have gone on with it already.
            if !alone {
                sound_by_ourselves();
            }
        }
        return;
    }
    let ended = calls(|calls| {
        let id = calls.id(number)?;
        calls.taken(&id).map(|ended| (id, ended))
    });
    if let Some((id, ended)) = ended {
        tell(main, &id, ended);
    }
}

/// An account and a room as one word.
pub fn place(account: &str, room: &str) -> String {
    format!("{account} {room}")
}

/// The call of the page is as `shown`. Its ID stays through reconnects.
pub fn show(id: String, shown: Shown) {
    if !allowed() {
        // Its sound then has nobody else to activate the session for it.
        on_main(move |main| {
            if SOUND_TOLD.get().is_some() && !ios_call_sound::own_session() {
                ios_call_sound::call(main, shown.video || !shown.direct);
                sound_by_ourselves();
            }
        });
        return;
    }
    on_main(move |main| {
        if calls(|calls| calls.has_ended(&id)) {
            return;
        }
        let number = NSUUID::new().UUIDString().to_string();
        // Before the call starts: CallKit activates the session as it is then.
        ios_call_sound::call(main, shown.video || !shown.direct);
        let acts = calls(|calls| calls.show(&id, &number, shown));
        for act in acts {
            perform(main, &id, act);
        }
    });
}

/// The user goes on with a held call from the page.
pub fn go_on(id: String) {
    on_main(move |main| {
        if let Some(resumes) = calls(|calls| calls.goes_on_alone(&id)) {
            tell(main, &id, resumes);
            sound_by_ourselves();
        } else if let Some(act) = calls(|calls| calls.go_on(&id)) {
            perform(main, &id, act);
        } else if let Some(resumes) = calls(|calls| calls.is_free(&id)) {
            tell(main, &id, resumes);
        }
    });
}

/// The ring or call is over, for `why`.
pub fn over(id: String, why: Over) {
    on_main(move |main| {
        perform(main, &id, Act::Over(why));
        if calls(|calls| !calls.any_shown()) {
            if ios_call_sound::own_session() {
                tell_sound(false);
                // Whoever plays stops on the main thread's next turn, and iOS
                // ends no session that something still plays in.
                DispatchQueue::main().exec_async(|| {
                    if calls(|calls| calls.any_shown()) {
                        // Another call has it by now.
                        tell_sound(true);
                    } else {
                        ios_call_sound::activate(false);
                    }
                });
            }
            ios_call_sound::over(main);
        }
    });
}

/// Whether the system rings for `id` or shows its call.
pub fn knows(id: &str) -> bool {
    calls(|calls| calls.number(id).is_some())
}

fn perform(main: MainThreadMarker, id: &str, act: Act) {
    // Over: forgotten first, so that the system's answer tells nobody.
    let number = match act {
        Act::Over(_) => calls(|calls| calls.over(id)),
        _ => calls(|calls| calls.number(id).map(str::to_owned)),
    };
    let Some(number) = number.and_then(|number| uuid(&number)) else {
        return;
    };
    let shown = calls(|calls| calls.shown(id).cloned());
    let name = shown.as_ref().map_or("", |shown| shown.name.as_str());
    let video = shown.as_ref().is_some_and(|shown| shown.video);
    // SAFETY, for all of these: actions and updates of our own, for a number
    // the system was given, on the main thread.
    match act {
        Act::Start => request(main, Changes::Starts(id.to_owned()), unsafe {
            let start = CXStartCallAction::initWithCallUUID_handle(
                CXStartCallAction::alloc(),
                &number,
                &handle(name),
            );
            start.setVideo(video);
            Retained::into_super(Retained::into_super(start))
        }),
        Act::Describe => with_provider(main, |provider| unsafe {
            provider.reportCallWithUUID_updated(&number, &describe(name, video));
        }),
        Act::Connected => with_provider(main, |provider| unsafe {
            provider.reportOutgoingCallWithUUID_connectedAtDate(&number, None);
        }),
        Act::Mute(muted) => {
            let action = unsafe {
                Retained::into_super(Retained::into_super(
                    CXSetMutedCallAction::initWithCallUUID_muted(
                        CXSetMutedCallAction::alloc(),
                        &number,
                        muted,
                    ),
                ))
            };
            let ours = number_of(&action);
            calls(|calls| calls.asks(&ours, id));
            request(main, Changes::Mutes(ours), action);
        }
        Act::GoOn => request(main, Changes::Else, unsafe {
            Retained::into_super(Retained::into_super(
                CXSetHeldCallAction::initWithCallUUID_onHold(
                    CXSetHeldCallAction::alloc(),
                    &number,
                    false,
                ),
            ))
        }),
        Act::Over(Over::Ended) => request(main, Changes::Else, unsafe {
            Retained::into_super(Retained::into_super(CXEndCallAction::initWithCallUUID(
                CXEndCallAction::alloc(),
                &number,
            )))
        }),
        Act::Over(why) => with_provider(main, |provider| unsafe {
            let reason = match why {
                Over::Unanswered => CXCallEndedReason::Unanswered,
                Over::Elsewhere => CXCallEndedReason::AnsweredElsewhere,
                Over::Failed => CXCallEndedReason::Failed,
                Over::ByOthers | Over::Ended => CXCallEndedReason::RemoteEnded,
            };
            provider.reportCallWithUUID_endedAtDate_reason(&number, None, reason);
        }),
    }
}

fn uuid(number: &str) -> Option<Retained<NSUUID>> {
    NSUUID::from_string(&NSString::from_str(number))
}

/// What the system may show as the one called. Never a Matrix ID.
fn handle(name: &str) -> Retained<CXHandle> {
    // SAFETY: any text is a generic handle.
    unsafe {
        CXHandle::initWithType_value(
            CXHandle::alloc(),
            CXHandleType::Generic,
            &NSString::from_str(name),
        )
    }
}

fn describe(name: &str, video: bool) -> Retained<CXCallUpdate> {
    // SAFETY: properties of an own object.
    unsafe {
        let update = CXCallUpdate::new();
        update.setRemoteHandle(Some(&handle(name)));
        update.setLocalizedCallerName(Some(&NSString::from_str(name)));
        update.setHasVideo(video);
        update.setSupportsHolding(true);
        update.setSupportsGrouping(false);
        update.setSupportsUngrouping(false);
        update.setSupportsDTMF(false);
        update
    }
}

/// What a request to the system is for, where its answer matters.
enum Changes {
    Starts(String),
    /// Mutes a call or not, by the action's own number.
    Mutes(String),
    Else,
}

/// By this the system hands an action of ours back.
fn number_of(action: &CXAction) -> String {
    // SAFETY: a property of the action.
    unsafe { action.UUID() }.UUIDString().to_string()
}

/// Asks the system for what the user did in the page. It then has the
/// provider's delegate do it. A call it does not take goes on without it, as
/// all do in the simulator, which has no call screen.
fn request(main: MainThreadMarker, changes: Changes, action: Retained<CXAction>) {
    with_kit(main, move |kit| {
        let done = on_answer(move |main, error| {
            request_settled(main, &changes, error);
        });
        // SAFETY: an own action, and a block that takes what CallKit gives it.
        unsafe {
            kit.controller
                .requestTransactionWithAction_completion(&action, &done);
        }
    });
}

/// What the system calls with its answer, an error's code or none, on a queue of
/// its own: `settled` runs on the main thread. As it has to be `Send`, it can
/// bring no marker of that thread along.
fn on_answer(
    settled: impl Fn(MainThreadMarker, Option<isize>) + Send + Sync + 'static,
) -> RcBlock<dyn Fn(*mut NSError)> {
    let settled = Arc::new(settled);
    RcBlock::new(move |error: *mut NSError| {
        #[cfg(target_abi = "sim")]
        answers_late();
        // SAFETY: null, or an error for as long as the block runs.
        let error = unsafe { error.as_ref() }.map(|error| error.code());
        let settled = settled.clone();
        on_main(move |main| settled(main, error));
    })
}

/// The system has said whether it does what it was asked for.
fn request_settled(main: MainThreadMarker, changes: &Changes, refused: Option<isize>) {
    let starts = match changes {
        Changes::Starts(id) => Some(id),
        _ => None,
    };
    if let Some(code) = refused {
        tracing::warn!(
            code,
            start = starts.is_some(),
            "the system refused a change of a call"
        );
        // Whatever it goes on showing, nobody is heard who may not know it.
        if let Changes::Mutes(ours) = changes
            && let Some(id) = calls(|calls| calls.not_done(ours))
        {
            tell(main, &id, Asked::Mute(true));
        }
        if let Some(id) = starts {
            let (alone, hold, goes_on) = calls(|calls| {
                let alone = calls.is_refused(id);
                (alone, calls.refused(id), calls.shown(id).is_some())
            });
            if let Some(hold) = hold {
                tell(main, id, hold);
            }
            // Nobody activates the session for it then, unless it was hung up
            // before the system answered, or the user went on with it already.
            if goes_on && !alone {
                sound_by_ourselves();
            }
        }
    } else if let Some(id) = starts
        && let Some(ended) = calls(|calls| calls.taken(id))
    {
        tell(main, id, ended);
    }
}

/// A slow machine, for a test in the simulator: the system's answer comes that
/// many seconds later.
#[cfg(target_abi = "sim")]
fn answers_late() {
    if let Some(seconds) = std::env::var("DIRAC_CALL_ANSWERS_LATE")
        .ok()
        .and_then(|seconds| seconds.parse().ok())
    {
        std::thread::sleep(Duration::from_secs(seconds));
    }
}

struct Kit {
    provider: Retained<CXProvider>,
    controller: Retained<CXCallController>,
    /// The provider holds it weakly.
    _delegate: Retained<Delegate>,
}

fn with_provider(main: MainThreadMarker, act: impl FnOnce(&CXProvider)) {
    with_kit(main, |kit| act(&kit.provider));
}

/// The app's one provider, made when a call or ring first needs it.
fn with_kit(main: MainThreadMarker, act: impl FnOnce(&Kit)) {
    thread_local! {
        static KIT: std::cell::OnceCell<Kit> = const { std::cell::OnceCell::new() };
    }
    KIT.with(|kit| {
        act(kit.get_or_init(|| {
            // SAFETY: objects of our own, and a serial queue on which the
            // delegate is called.
            unsafe {
                let configuration = CXProviderConfiguration::new();
                configuration.setIncludesCallsInRecents(false);
                configuration.setSupportsVideo(true);
                configuration.setMaximumCallGroups(1);
                configuration.setMaximumCallsPerCallGroup(1);
                let provider =
                    CXProvider::initWithConfiguration(CXProvider::alloc(), &configuration);
                let delegate: Retained<Delegate> =
                    msg_send![super(Delegate::alloc().set_ivars(())), init];
                provider.setDelegate_queue(
                    Some(ProtocolObject::from_ref(&*delegate)),
                    Some(&DispatchQueue::new("chat.dirac.calls", None)),
                );
                Kit {
                    provider,
                    controller: CXCallController::new(),
                    _delegate: delegate,
                }
            }
        }));
    });
}

/// The system ended the call `number` before it said whether it takes it. A
/// refusal comes right after that. If none does the call is held, so that nobody
/// is heard or seen who ended it, and after a minute it is over. An answer took
/// 19 s on a slow machine.
fn wait_for_an_answer(number: String) {
    tracing::info!("the system ended a call it has not taken yet");
    let after = |seconds, act: Box<dyn FnOnce(MainThreadMarker) + Send>| {
        if let Ok(then) = DispatchTime::try_from(Duration::from_secs(seconds)) {
            let _ = DispatchQueue::main().after(then, move || on_main(act));
        }
    };
    let late = number.clone();
    after(
        2,
        Box::new(move |main| {
            if let Some((id, what)) = calls(|calls| calls.no_answer_yet(&late)) {
                tracing::warn!("the system does not say whether it takes a call");
                tell(main, &id, what);
            }
        }),
    );
    after(
        60,
        Box::new(move |main| {
            if let Some((id, ended)) = calls(|calls| calls.unanswered(&number)) {
                tracing::warn!("the system never said whether it takes a call");
                tell(main, &id, ended);
            }
        }),
    );
}

/// The system mutes one of its calls, or not: because the user wants it there,
/// or because we asked for it, which can be long ago by now.
fn mutes(main: MainThreadMarker, action: &CXSetMutedCallAction) {
    // SAFETY: a property of the action.
    let muted = unsafe { action.isMuted() };
    let ours = calls(|calls| calls.answered(&number_of(action), muted));
    tracing::info!(
        muted,
        ours = ours.is_some(),
        "the system mutes a call or not"
    );
    let Some((id, told, act)) = ours else {
        return asked(main, action, Asked::Mute(muted));
    };
    if let Some(told) = told {
        tell(main, &id, told);
    }
    if let Some(act) = act {
        perform(main, &id, act);
    }
    // SAFETY: the action CallKit handed over is done.
    unsafe { action.fulfill() };
}

/// The system wants something done with one of its calls.
fn asked(main: MainThreadMarker, action: &CXCallAction, what: Asked) {
    // SAFETY: a property of the action CallKit hands over.
    let number = unsafe { action.callUUID() }.UUIDString().to_string();
    let told = calls(|calls| {
        let id = calls.id(&number)?;
        calls.asked(&id, what).map(|what| (id, what))
    });
    if what == Asked::End && calls(|calls| calls.ended_early(&number)) {
        wait_for_an_answer(number);
    }
    if let Some((id, what)) = told {
        tell(main, &id, what);
        if what == Asked::Hold(false)
            && let Some(act) = calls(|calls| calls.after_hold(&id))
        {
            perform(main, &id, act);
        }
    }
    // SAFETY: as above. Done, or known to the page already.
    unsafe { action.fulfill() };
}

/// What CallKit hands over may go to the main thread.
struct Handed<T>(T);
// SAFETY: the delegate uses neither the action nor its objects after this, and
// CallKit takes an action's answer on any thread.
unsafe impl<T> Send for Handed<T> {}

/// The system's word comes on a queue of its own, and what it means for the call
/// is done on the main thread, which can be busy for seconds. What `asked` takes
/// from the others is taken at once.
fn hand_over<T: 'static>(
    asked: Option<Asked>,
    what: T,
    act: impl FnOnce(MainThreadMarker, T) + Send + 'static,
) {
    let takes = asked
        .filter(|asked| matches!(asked, Asked::Mute(true) | Asked::Hold(true) | Asked::End))
        .and_then(Asked::word);
    let hush = move |begins| {
        if let (Some(word), Some(hush)) = (takes, HUSH.get()) {
            hush(word, begins);
        }
    };
    hush(true);
    let handed = Handed(what);
    DispatchQueue::main().exec_async(move || {
        let Handed(what) = { handed };
        let main = MainThreadMarker::new().expect("the main queue runs on the main thread");
        act(main, what);
        hush(false);
    });
}

define_class!(
    // SAFETY: NSObject has no rules for its subclasses, and this one no Drop.
    #[unsafe(super(NSObject))]
    #[ivars = ()]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    // SAFETY: the methods have the signatures of the protocol.
    unsafe impl CXProviderDelegate for Delegate {
        #[unsafe(method(providerDidReset:))]
        fn reset(&self, _provider: &CXProvider) {
            hand_over(Some(Asked::End), (), |main, ()| {
                let over = calls(Calls::reset);
                calls(|calls| calls.all_ended_early())
                    .into_iter()
                    .for_each(wait_for_an_answer);
                for (id, what) in over {
                    tell(main, &id, what);
                }
            });
        }

        #[unsafe(method(provider:performStartCallAction:))]
        fn start(&self, provider: &CXProvider, action: &CXStartCallAction) {
            hand_over(
                None,
                (provider.retain(), action.retain()),
                // SAFETY: the action's own number, and that it is done: the page
                // is connecting.
                |_, (provider, action)| unsafe {
                    provider.reportOutgoingCallWithUUID_startedConnectingAtDate(
                        &action.callUUID(),
                        None,
                    );
                    action.fulfill();
                },
            );
        }

        #[unsafe(method(provider:performAnswerCallAction:))]
        fn answer(&self, _provider: &CXProvider, action: &CXAnswerCallAction) {
            hand_over(None, action.retain(), |main, action| {
                asked(main, &action, Asked::Answer);
            });
        }

        #[unsafe(method(provider:performEndCallAction:))]
        fn end(&self, _provider: &CXProvider, action: &CXEndCallAction) {
            hand_over(Some(Asked::End), action.retain(), |main, action| {
                asked(main, &action, Asked::End);
            });
        }

        #[unsafe(method(provider:performSetMutedCallAction:))]
        fn mute(&self, _provider: &CXProvider, action: &CXSetMutedCallAction) {
            // SAFETY: a property of the action.
            let muted = unsafe { action.isMuted() };
            hand_over(Some(Asked::Mute(muted)), action.retain(), |main, action| {
                mutes(main, &action);
            });
        }

        #[unsafe(method(provider:performSetHeldCallAction:))]
        fn hold(&self, _provider: &CXProvider, action: &CXSetHeldCallAction) {
            // SAFETY: a property of the action.
            let what = Asked::Hold(unsafe { action.isOnHold() });
            hand_over(Some(what), action.retain(), move |main, action| {
                asked(main, &action, what);
            });
        }

        #[unsafe(method(provider:didActivateAudioSession:))]
        fn sound(&self, _provider: &CXProvider, _session: &AVAudioSession) {
            hand_over(None, (), |_, ()| {
                tracing::info!("the system gives the call its sound");
                tell_sound(true);
            });
        }

        #[unsafe(method(provider:didDeactivateAudioSession:))]
        fn silence(&self, _provider: &CXProvider, _session: &AVAudioSession) {
            hand_over(None, (), |_, ()| {
                tracing::info!("the system takes the call's sound");
                tell_sound(false);
            });
        }
    }
);
