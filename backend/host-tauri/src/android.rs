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

use std::{path::PathBuf, sync::OnceLock};

use jni::{
    Env, EnvUnowned, JavaVM,
    errors::ThrowRuntimeExAndDefault,
    objects::{Global, JClass, JObject, JString},
    refs::Reference as _,
    sys::{jboolean, jint, jlong, jobject},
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
        let process = Process::new(root, crate::default_device_name(), None, None)?;
        // No window shows the app (unless one came while this started):
        // presence says so, and no account syncs until one does.
        if !process::on_screen() {
            dirac_core::set_in_background(true);
            process.pause_now();
        }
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
    // Notifications follow the process's backend whichever way it started.
    crate::notifier::android::start(
        process.root().to_path_buf(),
        crate::notifier::process_connect(),
    );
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

/// The Java `PushDone` of one push, told exactly once: what the work comes
/// to and whether an account here has its tag, or false when the work ends
/// without saying (a panic, a task dropped with the runtime). Kotlin's
/// wrapper also lets one call through only.
struct Done(Option<Global<JObject<'static>>>);

impl Done {
    fn tell(mut self, handled: bool, known: bool) {
        self.say(handled, known);
    }

    fn say(&mut self, handled: bool, known: bool) {
        let (Some(done), Some(vm)) = (self.0.take(), vm()) else {
            return;
        };
        let told = vm.attach_current_thread(|env| -> jni::errors::Result<()> {
            env.call_method(
                &done,
                jni::jni_str!("done"),
                jni::jni_sig!("(ZZ)V"),
                &[jni::JValue::Bool(handled), jni::JValue::Bool(known)],
            )?;
            Ok(())
        });
        if let Err(error) = told {
            tracing::error!(%error, "could not say how a push went");
        }
    }
}

impl Drop for Done {
    fn drop(&mut self) {
        self.say(false, false);
    }
}

/// `DiracBackend.nativePush(tag, roomId, eventId, unread, highPriority,
/// done)`: one push for one account, handed to the backend
/// (`Backend::push`) on its own threads. `unread` is -1 when the push gave
/// no count; `room_id`, `event_id` and `done` may be null. `budget_ms` is
/// the time the push may take from now, the backend's start included.
/// `done` hears exactly once whether the push is done with
/// (`process::handled`). What fails before the work is queued throws to
/// Kotlin, which says false.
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
    budget_ms: jlong,
) {
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_millis(u64::try_from(budget_ms).unwrap_or(0));
    env.with_env(|env| -> Result<(), jni::errors::Error> {
        let push = dirac_core::push::Push {
            tag: tag.try_to_string(env)?,
            room_id: string(env, &room_id)?,
            event_id: string(env, &event_id)?,
            unread: u64::try_from(unread).ok(),
            high_priority,
        };
        let done = Done(
            (!done.is_null())
                .then(|| env.new_global_ref(&done))
                .transpose()?,
        );
        tauri::async_runtime::spawn(async move {
            let (handled, known) = match process::current() {
                Some(process) => match process.backend().await {
                    Ok(backend) => {
                        let budget = deadline.saturating_duration_since(std::time::Instant::now());
                        let outcome = backend.push_within(push, budget).await;
                        tracing::info!(?outcome, "a push was handled");
                        (process::handled(&outcome), process::known(&outcome))
                    }
                    Err(error) => {
                        tracing::error!(%error, "a push came, and the backend did not start");
                        (false, false)
                    }
                },
                None => (false, false),
            };
            done.tell(handled, known);
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeCatchUp(tag, rooms, done, budgetMs)`: the account
/// of `tag`, whose oldest alerts the push queue collapsed, caught up
/// (`Backend::catch_up_within`). `rooms` holds a line "count<TAB>room" for
/// each room, and nothing for every room. `done` as for `nativePush`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeCatchUp<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    tag: JString<'local>,
    rooms: JString<'local>,
    done: JObject<'local>,
    budget_ms: jlong,
) {
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_millis(u64::try_from(budget_ms).unwrap_or(0));
    env.with_env(|env| -> Result<(), jni::errors::Error> {
        let tag = tag.try_to_string(env)?;
        let rooms = process::catch_up_rooms(&rooms.try_to_string(env)?);
        let done = Done(
            (!done.is_null())
                .then(|| env.new_global_ref(&done))
                .transpose()?,
        );
        tauri::async_runtime::spawn(async move {
            let (handled, known) = match process::current() {
                Some(process) => match process.backend().await {
                    Ok(backend) => {
                        let budget = deadline.saturating_duration_since(std::time::Instant::now());
                        let outcome = backend.catch_up_within(tag, rooms, budget).await;
                        tracing::info!(?outcome, "a catch-up was handled");
                        (process::handled(&outcome), process::known(&outcome))
                    }
                    Err(error) => {
                        tracing::error!(%error, "a catch-up came, and the backend did not start");
                        (false, false)
                    }
                },
                None => (false, false),
            };
            done.tell(handled, known);
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativePushTags(budgetMs)`: the tags of this install's
/// accounts that have a pusher (`Backend::push_tags`), a line each; null when
/// the backend could not say within `budget_ms`, its start included. Waits
/// for the answer on the caller's thread.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativePushTags<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    budget_ms: jlong,
) -> JString<'local> {
    env.with_env(|env| -> Result<JString<'local>, jni::errors::Error> {
        let budget = std::time::Duration::from_millis(u64::try_from(budget_ms).unwrap_or(0));
        let named = tauri::async_runtime::block_on(async {
            tokio::time::timeout(budget, async {
                let process = process::current().ok_or("there is no backend")?;
                let backend = process.backend().await?;
                backend.push_tags().await.map_err(|error| error.message)
            })
            .await
            .unwrap_or_else(|_| Err("it took too long".to_owned()))
        });
        match named {
            Ok(tags) => env.new_string(tags.join("\n")),
            Err(error) => {
                tracing::error!(%error, "the accounts to catch up could not be named");
                Ok(JString::null())
            }
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeSyncBriefly(tag, done, budgetMs)`: the pushes so far
/// are handled, and the account of `tag` syncs for a moment
/// (`Backend::sync_briefly_within`). `done` hears false when a newer push
/// cut it short, and true otherwise: it is not tried again.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeSyncBriefly<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    tag: JString<'local>,
    done: JObject<'local>,
    budget_ms: jlong,
) {
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_millis(u64::try_from(budget_ms).unwrap_or(0));
    env.with_env(|env| -> Result<(), jni::errors::Error> {
        let tag = tag.try_to_string(env)?;
        let done = Done(
            (!done.is_null())
                .then(|| env.new_global_ref(&done))
                .transpose()?,
        );
        tauri::async_runtime::spawn(async move {
            let started = std::time::Instant::now();
            let outcome = match process::current() {
                Some(process) => match process.backend().await {
                    Ok(backend) => {
                        let budget = deadline.saturating_duration_since(std::time::Instant::now());
                        backend.sync_briefly_within(tag, budget).await
                    }
                    Err(_) => dirac_core::push::BriefSync::Failed,
                },
                None => dirac_core::push::BriefSync::Failed,
            };
            tracing::info!(?outcome, took = ?started.elapsed(), "a brief sync after pushes");
            use dirac_core::push::BriefSync;
            done.tell(
                outcome != BriefSync::Cut,
                outcome != BriefSync::UnknownAccount,
            );
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeEndBriefSyncs()`: Android's time for the push
/// worker's run is over (`Backend::end_brief_syncs`).
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeEndBriefSyncs<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        if let Some(backend) = process::current().and_then(|process| process.started().cloned()) {
            backend.end_brief_syncs();
        }
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// The order of the last token change the backend was given: one handed
/// over earlier but arriving later is dropped.
static TOKEN_ORDER: tokio::sync::Mutex<i64> = tokio::sync::Mutex::const_new(0);

/// `DiracBackend.nativeSetPushToken(platform, appId, token, order)`: this
/// install's push token for every account's pusher, or null when the
/// platform took it back (`Backend::set_push_token`). `order` rises with
/// each change as Kotlin received it; the changes take effect in that order,
/// one at a time, and one older than what took effect is dropped.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeSetPushToken<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    platform: JString<'local>,
    app_id: JString<'local>,
    token: JString<'local>,
    order: jlong,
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
            let mut last = TOKEN_ORDER.lock().await;
            if !process::newer_token(&mut last, order) {
                tracing::info!("an older push token change came late, and was dropped");
                return;
            }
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

/// `DiracBackend.nativeCloseRenewals(budgetMs)`: the process is about to be
/// ended from outside (`Restart`). Waits up to `budget_ms` for every
/// account's session renewal under way to be stored, and lets none start
/// after it (`Backend::close_renewals`).
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeCloseRenewals<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    budget_ms: jlong,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        let Some(backend) = process::current().and_then(|process| process.started().cloned())
        else {
            return Ok(());
        };
        let budget = std::time::Duration::from_millis(u64::try_from(budget_ms).unwrap_or(0));
        // On a worker; past the budget it goes on there, still holding off
        // any new renewal, until the process ends.
        let mut closing =
            tauri::async_runtime::spawn(async move { backend.close_renewals().await });
        tauri::async_runtime::block_on(async {
            if tokio::time::timeout(budget, &mut closing).await.is_err() {
                tracing::warn!("a session renewal was still under way as the process ended");
            }
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeOnScreen(on)`: whether an activity of the app is on
/// screen now, as the activity's own resume and pause say.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeOnScreen<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    on: jboolean,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        process::set_on_screen(on);
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeTrimMemory()`: the system is short of memory
/// (`DiracApplication.onTrimMemory` at a level of real pressure, never for
/// the app merely being hidden). Lets go of the kept media bodies and of the
/// timelines no screen can be showing.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeTrimMemory<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        if let Some(process) = process::current() {
            process.release_under_pressure();
        }
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
