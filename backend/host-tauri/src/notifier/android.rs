//! The Android output: `chat.dirac.notifications.DiracNotifications`, called
//! over JNI with the application context, which the activity or the
//! headless start keeps for the process (`crate::android`).

use std::{path::PathBuf, sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use jni::{
    Env, JValue, jni_sig, jni_str,
    objects::{JClass, JClassLoader, JObject},
    refs::LoaderContext,
    strings::JNIStr,
};
use serde_json::{Value, json};
use tokio::sync::{Semaphore, mpsc};

use super::{
    BoxFuture, Close, Connect, Forget, Notifier, Output, Settings, Shown, Trigger, artwork, wire,
};

/// Starts the notifier with the backend `connect` reaches, keeping its
/// ledger and settings in `dir`. Once per process: a later call does
/// nothing.
pub fn start(dir: PathBuf, connect: Connect) {
    if super::get().is_some() {
        return;
    }
    let notifier = Notifier::new(Arc::new(Android), Trigger::Native, Some(dir));
    let installed = super::install(notifier.clone());
    if Arc::ptr_eq(&installed, &notifier) {
        notifier.start(connect);
    }
}

/// The output through the app's Kotlin helper.
pub struct Android;

impl Output for Android {
    fn show<'a>(
        &'a self,
        shown: &'a Shown,
        settings: Settings,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut request = wire::post(shown, settings);
            let mut pending = start_artwork(shown, settings);
            if let Some(pictures) = &mut pending {
                for (kind, bytes) in artwork::before_post(pictures).await {
                    put_picture(&mut request, kind, &bytes);
                }
            }
            let request = request.to_string();
            // Returns once Android lists the notification, which takes a
            // moment: off the async runtime's workers.
            let answer = blocking(move || {
                call(|env, class, context| {
                    let json = env.new_string(&request)?;
                    env.call_static_method(
                        class,
                        jni_str!("post"),
                        jni_sig!("(Landroid/content/Context;Ljava/lang/String;)I"),
                        &[JValue::Object(context), JValue::Object(&json)],
                    )?
                    .i()
                })
            })
            .await?;
            if answer == 1
                && let Some(mut pictures) = pending
                && let Shown::Message {
                    account,
                    notification,
                    ..
                } = shown
            {
                let mut update = json!({
                    "account": account,
                    "roomId": notification.room_id,
                    "eventId": notification.event_id,
                });
                tauri::async_runtime::spawn(async move {
                    while let Some((kind, bytes)) = pictures.recv().await {
                        put_picture(&mut update, kind, &bytes);
                        while let Ok((kind, bytes)) = pictures.try_recv() {
                            put_picture(&mut update, kind, &bytes);
                        }
                        update_artwork(update.to_string()).await;
                        if let Some(fields) = update.as_object_mut() {
                            fields.remove("senderIcon");
                            fields.remove("conversationIcon");
                        }
                    }
                });
            }
            posted(answer, shown)
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        let request = wire::cancel(close).to_string();
        Box::pin(async move {
            let gone = blocking(move || {
                call(|env, class, context| {
                    let json = env.new_string(&request)?;
                    env.call_static_method(
                        class,
                        jni_str!("cancel"),
                        jni_sig!("(Landroid/content/Context;Ljava/lang/String;)Z"),
                        &[JValue::Object(context), JValue::Object(&json)],
                    )?
                    .z()
                })
            })
            .await?;
            if gone {
                Ok(())
            } else {
                Err("Android still shows what was to be closed".to_owned())
            }
        })
    }

    fn forget<'a>(&'a self, forget: &'a Forget) -> BoxFuture<'a, Result<(), String>> {
        let request = wire::forget(forget).to_string();
        Box::pin(async move {
            let done = blocking(move || {
                call(|env, class, context| {
                    let json = env.new_string(&request)?;
                    env.call_static_method(
                        class,
                        jni_str!("forget"),
                        jni_sig!("(Landroid/content/Context;Ljava/lang/String;)Z"),
                        &[JValue::Object(context), JValue::Object(&json)],
                    )?
                    .z()
                })
            })
            .await?;
            if done {
                Ok(())
            } else {
                Err("Android did not answer".to_owned())
            }
        })
    }

    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let done = blocking(move || {
                call(|env, class, context| {
                    env.call_static_method(
                        class,
                        jni_str!("hideText"),
                        jni_sig!("(Landroid/content/Context;)Z"),
                        &[JValue::Object(context)],
                    )?
                    .z()
                })
            })
            .await?;
            if done {
                Ok(())
            } else {
                Err("Android did not take every change".to_owned())
            }
        })
    }

    fn in_front(&self) -> bool {
        call(|env, class, _| {
            env.call_static_method(class, jni_str!("foreground"), jni_sig!("()Z"), &[])?
                .z()
        })
        .unwrap_or(false)
    }
}

/// Starts the app anew (`Restart.app`, `scripts/prepare-android-backend.mjs`):
/// the window's way to the backend stopped answering. A session renewal under
/// way is stored first.
pub fn restart_app() -> Result<(), String> {
    call_in(
        jni_str!("chat.dirac.backend.Restart"),
        |env, class, context| {
            env.call_static_method(
                class,
                jni_str!("app"),
                jni_sig!("(Landroid/content/Context;)V"),
                &[JValue::Object(context)],
            )?;
            Ok(())
        },
    )
}

/// A session renewal is under way with the app off the screen: has Android
/// neither freeze nor end the process until it is stored
/// (`DiracBackend.renewalBegan`, `scripts/prepare-android-backend.mjs`).
pub(crate) async fn hold_for_renewal() -> Result<(), String> {
    blocking(|| {
        call_in(
            jni_str!("chat.dirac.backend.DiracBackend"),
            |env, class, context| {
                env.call_static_method(
                    class,
                    jni_str!("renewalBegan"),
                    jni_sig!("(Landroid/content/Context;)V"),
                    &[JValue::Object(context)],
                )?;
                Ok(())
            },
        )
    })
    .await
}

/// Puts pictures that came after the post into it. The message is listed
/// already and its acknowledgement does not wait for this; a change Android
/// did not take is made again on what it lists then.
async fn update_artwork(request: String) {
    const TRIES: u32 = 4;
    for tried in 1..=TRIES {
        let request = request.clone();
        let answer = blocking(move || {
            call(|env, class, context| {
                let json = env.new_string(&request)?;
                env.call_static_method(
                    class,
                    jni_str!("updateArtwork"),
                    jni_sig!("(Landroid/content/Context;Ljava/lang/String;)I"),
                    &[JValue::Object(context), JValue::Object(&json)],
                )?
                .i()
            })
        })
        .await;
        match answer {
            Ok(0) | Err(_) if tried < TRIES => {
                tracing::info!(?answer, tried, "a notification's picture is put in again");
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            answer => {
                tracing::info!(?answer, "a notification's picture came after it");
                return;
            }
        }
    }
}

fn put_picture(request: &mut Value, kind: artwork::Icon, bytes: &[u8]) {
    let field = match kind {
        artwork::Icon::Sender => "senderIcon",
        artwork::Icon::Conversation => "conversationIcon",
    };
    request[field] = json!(STANDARD.encode(bytes));
}

/// Fetches the pictures that a message's notification shows, unless the user
/// wants none loaded: initials stand there then.
fn start_artwork(
    shown: &Shown,
    settings: Settings,
) -> Option<mpsc::UnboundedReceiver<artwork::Picture>> {
    if !settings.pictures {
        return None;
    }
    static FETCHES: Semaphore = Semaphore::const_new(8);
    const FETCH_WAIT: Duration = Duration::from_secs(8);
    let Shown::Message {
        account,
        sign_in: Some(sign_in),
        notification,
        direct,
        ..
    } = shown
    else {
        return None;
    };
    let backend = crate::process::current()?.started()?.clone();
    let (send, receiver) = mpsc::unbounded_channel();
    let fetch = |kind, sender: Option<String>| {
        let Ok(permit) = FETCHES.try_acquire() else {
            return;
        };
        let backend = backend.clone();
        let account = account.clone();
        let sign_in = sign_in.clone();
        let room = notification.room_id.clone();
        let send = send.clone();
        tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let found = |bytes| {
                let _ = send.send((kind, bytes));
            };
            let _ = tokio::time::timeout(
                FETCH_WAIT,
                backend.notification_avatar(&account, &sign_in, &room, sender.as_deref(), found),
            )
            .await;
        });
    };
    fetch(artwork::Icon::Sender, Some(notification.sender.clone()));
    if !direct {
        fetch(artwork::Icon::Conversation, None);
    }
    Some(receiver)
}

/// What `DiracNotifications.post` answered, for `shown`: listed by Android
/// (1), not taken (0), or not shown because the user turned the app's
/// notifications or that kind off (2), which settles a message but fails
/// the test Settings asks for.
fn posted(answer: i32, shown: &Shown) -> Result<(), String> {
    match answer {
        1 => Ok(()),
        2 if !matches!(shown, Shown::Test) => Ok(()),
        2 => Err("the app may not post notifications".to_owned()),
        _ => Err("Android did not take the notification".to_owned()),
    }
}

/// Runs a JNI call off the async runtime's workers: Android answers a
/// notification call over binder, which can take a moment.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
}

/// Calls into the Kotlin helper with the class and the application context,
/// which the activity or the headless start kept (`crate::android`).
fn call<T>(
    work: impl FnOnce(&mut Env, &JClass, &JObject) -> Result<T, jni::errors::Error>,
) -> Result<T, String> {
    call_in(
        jni_str!("chat.dirac.notifications.DiracNotifications"),
        work,
    )
}

/// The same with the class `name` of the app.
fn call_in<T>(
    name: &JNIStr,
    work: impl FnOnce(&mut Env, &JClass, &JObject) -> Result<T, jni::errors::Error>,
) -> Result<T, String> {
    let (Some(vm), Some(global)) = (crate::android::vm(), crate::android::context()) else {
        return Err("the app's context is not known yet".to_owned());
    };
    vm.attach_current_thread(|env| -> Result<T, jni::errors::Error> {
        let context = env.new_local_ref(&**global)?;
        // A thread the runtime made finds the app's classes only through
        // the app's own class loader.
        let loader = env
            .call_method(
                &context,
                jni_str!("getClassLoader"),
                jni_sig!("()Ljava/lang/ClassLoader;"),
                &[],
            )?
            .l()?;
        let loader = env.cast_local::<JClassLoader>(loader)?;
        let class = LoaderContext::Loader(&loader).load_class(env, name, true)?;
        work(env, &class, &context)
    })
    .map_err(|error| error.to_string())
}
