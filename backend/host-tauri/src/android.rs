//! The backend's way in from Kotlin on Android: the native methods of
//! `chat.dirac.backend.DiracBackend` (`scripts/prepare-android-backend.mjs`),
//! which a push service, a receiver or a worker calls with or without an
//! activity, and the Java VM and application context that native code
//! needs in either case.
//!
//! A process Android starts for a push has no activity, so tao never runs:
//! nothing registers the VM with `ndk-context`, and Tauri never resolves
//! paths. The headless start does what the backend needs of that itself,
//! and leaves `ndk-context` alone, which tao registers once and only once
//! when an activity is created later.

use std::{
    path::PathBuf,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

use jni::{
    Env, EnvUnowned, JavaVM,
    errors::ThrowRuntimeExAndDefault,
    objects::{Global, JClass, JObject, JString},
    refs::Reference as _,
    sys::{jboolean, jint, jobject},
};

use crate::process::{self, Process};

/// The Java VM and the application's context.
struct Java {
    vm: JavaVM,
    context: Global<JObject<'static>>,
}

static JAVA: OnceLock<Java> = OnceLock::new();

/// The process's Java VM, once the activity or the headless start has
/// been seen. Code that may run without an activity takes it from here,
/// never from `ndk-context`.
pub fn vm() -> Option<JavaVM> {
    JAVA.get().map(|java| java.vm.clone())
}

/// The application's context (a global reference that lives as long as the
/// process), once the activity or the headless start has been seen.
pub fn context() -> Option<&'static Global<JObject<'static>>> {
    JAVA.get().map(|java| &java.context)
}

/// Keeps the VM and the application context a native method was given.
fn remember(env: &mut Env, context: &JObject) -> jni::errors::Result<()> {
    if JAVA.get().is_some() {
        return Ok(());
    }
    let vm = env.get_java_vm()?;
    let context = env.new_global_ref(context)?;
    let _ = JAVA.set(Java { vm, context });
    Ok(())
}

/// Keeps the VM and the application context tao registered with
/// `ndk-context` when the activity was created, before Tauri runs any
/// plugin's setup.
pub(crate) fn remember_from_activity() -> Result<(), String> {
    if JAVA.get().is_some() {
        return Ok(());
    }
    let android = ndk_context::android_context();
    // SAFETY: the pointer tao registered for this process's Java VM, which
    // lives as long as the process.
    let vm = unsafe { JavaVM::from_raw(android.vm().cast()) };
    let context = vm
        .attach_current_thread(|env| -> jni::errors::Result<_> {
            let raw: jobject = android.context().cast();
            // SAFETY: a global reference to the application context that tao
            // owns and never deletes while the process runs. It is borrowed
            // as such, not taken over: `as_cast_raw` is the API for a
            // reference this code does not own, local or global.
            let borrowed = unsafe { env.as_cast_raw::<Global<JObject<'static>>>(&raw)? };
            env.new_global_ref(&*borrowed)
        })
        .map_err(|error| error.to_string())?;
    let _ = JAVA.set(Java { vm, context });
    Ok(())
}

/// Sets up the process's backend without a window, and starts it with
/// every account's sync paused, unless the activity set it up already.
/// False when the backend cannot run in this process.
fn start_headless(env: &mut Env, context: &JObject, data_dir: String) -> bool {
    if let Err(error) = remember(env, context) {
        tracing::error!(%error, "the app's context could not be kept");
        return false;
    }
    crate::install_runtime();
    let root = process::android_root(&PathBuf::from(data_dir));
    let made = process::get_or_make(|| {
        let tls = crate::tls::init();
        if let Err(error) = &tls {
            tracing::error!(%error, "certificate checks could not be set up");
        }
        let process = Process::new(root, crate::default_device_name(), None)?;
        // No window shows the app: presence says so, and no account syncs
        // until one does.
        dirac_core::set_in_background(true);
        process.pause_now();
        Ok::<_, std::io::Error>(match tls {
            Ok(()) => process,
            Err(_) => process.unusable(crate::NO_SECURE_CONNECTIONS),
        })
    });
    let (process, made) = match made {
        Ok(made) => made,
        Err(error) => {
            tracing::error!(%error, "the backend's folder could not be made");
            return false;
        }
    };
    if let Some(why) = process.why_unusable() {
        tracing::error!(%why, "the backend cannot run in this process");
        return false;
    }
    if made {
        tracing::info!("the backend starts without a window");
        tauri::async_runtime::spawn(async move {
            let started = std::time::Instant::now();
            let locking = process.clone();
            // Another copy of the app may still let go of the folder (an
            // update replacing it): wait as the app's own start does, off
            // the runtime's threads.
            let _ = tauri::async_runtime::spawn_blocking(move || {
                locking.take_root_lock(crate::ROOT_LOCK_PATIENCE)
            })
            .await;
            match process.backend().await {
                Ok(backend) => {
                    tracing::info!(
                        took = ?started.elapsed(),
                        "the backend started without a window"
                    );
                    let (accounts, ready) = backend.restored().await;
                    tracing::info!(
                        took = ?started.elapsed(),
                        accounts,
                        ready,
                        "the accounts were restored without a window"
                    );
                }
                Err(error) => tracing::error!(%error, "the backend did not start"),
            }
        });
    }
    true
}

/// How many of the app's activities are alive now, as the app's
/// `Application` counts them (`DiracApplication`).
static ACTIVITIES: AtomicUsize = AtomicUsize::new(0);

/// Whether Tauri has opened the windows it opens at start: before that, an
/// activity is the first one, which Tauri gives its window itself.
static READY: AtomicBool = AtomicBool::new(false);

/// Opens the app's window again, in an activity created after the one
/// before was destroyed (set by the plugin's setup).
static OPEN_WINDOW: OnceLock<Box<dyn Fn(bool) + Send + Sync>> = OnceLock::new();

/// Serializes the openings, so that two reasons at once open one window.
static OPENING: Mutex<()> = Mutex::new(());

/// Says how the app's window is opened again.
pub(crate) fn set_window_opener(open: Box<dyn Fn(bool) + Send + Sync>) {
    let _ = OPEN_WINDOW.set(open);
}

/// Tauri has opened its first window.
pub(crate) fn app_ready() {
    READY.store(true, Ordering::SeqCst);
}

/// Opens the app's window again when an activity is alive and no window
/// shows it, on a thread of its own: Tauri's event loop creates it. After
/// an activity was destroyed, `after_destroyed`: its window may take a
/// moment to be forgotten.
fn open_window_if_needed(after_destroyed: bool) {
    if !READY.load(Ordering::SeqCst) || ACTIVITIES.load(Ordering::SeqCst) == 0 {
        return;
    }
    std::thread::spawn(move || {
        let _opening = OPENING.lock().unwrap();
        if let Some(open) = OPEN_WINDOW.get() {
            open(after_destroyed);
        }
    });
}

/// A Java string, or `None` for null.
fn string(env: &Env, text: &JString) -> jni::errors::Result<Option<String>> {
    if text.is_null() {
        return Ok(None);
    }
    text.try_to_string(env).map(Some)
}

/// `DiracBackend.nativeStart(context, dataDir)`: makes sure the backend runs
/// in this process. False when it cannot run here.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeStart<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    context: JObject<'local>,
    data_dir: JString<'local>,
) -> jboolean {
    env.with_env(|env| -> Result<bool, jni::errors::Error> {
        let data_dir = data_dir.try_to_string(env)?;
        Ok(start_headless(env, &context, data_dir))
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativePush(tag, roomId, eventId, unread, highPriority,
/// done)`: one push for one account, handed to the backend
/// (`Backend::push`) on its own threads. `unread` is -1 when the push gave
/// no count; `room_id`, `event_id` and `done` may be null. `done` hears once
/// whether the push was handled.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativePush<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    tag: JString<'local>,
    room_id: JString<'local>,
    event_id: JString<'local>,
    unread: jint,
    high_priority: jboolean,
    done: JObject<'local>,
) {
    env.with_env(|env| -> Result<(), jni::errors::Error> {
        let push = dirac_core::push::Push {
            tag: tag.try_to_string(env)?,
            room_id: string(env, &room_id)?,
            event_id: string(env, &event_id)?,
            unread: u64::try_from(unread).ok(),
            high_priority,
        };
        let done = (!done.is_null())
            .then(|| env.new_global_ref(&done))
            .transpose()?;
        tauri::async_runtime::spawn(async move {
            let handled = match process::current() {
                Some(process) => match process.backend().await {
                    Ok(backend) => {
                        let outcome = backend.push(push).await;
                        tracing::info!(?outcome, "a push was handled");
                        process::handled(&outcome)
                    }
                    Err(error) => {
                        tracing::error!(%error, "a push came, and the backend did not start");
                        false
                    }
                },
                None => false,
            };
            if let (Some(done), Some(vm)) = (done, vm()) {
                let told = vm.attach_current_thread(|env| -> jni::errors::Result<()> {
                    env.call_method(
                        &done,
                        jni::jni_str!("done"),
                        jni::jni_sig!("(Z)V"),
                        &[jni::JValue::Bool(handled)],
                    )?;
                    Ok(())
                });
                if let Err(error) = told {
                    tracing::error!(%error, "could not say how a push went");
                }
            }
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeSetPushToken(platform, appId, token)`: this
/// install's push token for every account's pusher, or null when the
/// platform took it back (`Backend::set_push_token`).
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeSetPushToken<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    platform: JString<'local>,
    app_id: JString<'local>,
    token: JString<'local>,
) {
    env.with_env(|env| -> Result<(), jni::errors::Error> {
        let platform = platform.try_to_string(env)?;
        let Some(platform) = process::push_platform(&platform) else {
            tracing::error!(%platform, "a push token for a platform the backend does not know");
            return Ok(());
        };
        let params = dirac_protocol::push::SetPushTokenParams {
            platform,
            app_id: app_id.try_to_string(env)?,
            token: string(env, &token)?,
            gateway: None,
        };
        tauri::async_runtime::spawn(async move {
            let Some(process) = process::current() else {
                return;
            };
            let set = match process.backend().await {
                Ok(backend) => backend
                    .set_push_token(params)
                    .await
                    .map_err(|error| error.message),
                Err(error) => Err(error),
            };
            if let Err(error) = set {
                tracing::error!(%error, "the push token could not be kept");
            }
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeActivities(alive, created)`: the app's activities
/// alive now, after one was created, or after one was destroyed and its
/// webview taken down. An activity alive without a window gets it back: one
/// created after the process lost its window at once, one created while the
/// window before it still showed once that one is gone.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeActivities<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    alive: jint,
    created: jboolean,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        ACTIVITIES.store(alive.max(0) as usize, Ordering::SeqCst);
        open_window_if_needed(!created);
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
