//! The Android output: `chat.dirac.notifications.DiracNotifications`, called
//! over JNI with the application context, which the activity or the
//! headless start keeps for the process (`crate::android`).

use std::{path::PathBuf, sync::Arc};

use jni::{
    Env, JValue, jni_sig, jni_str,
    objects::{JClass, JClassLoader, JObject},
    refs::LoaderContext,
};

use super::{BoxFuture, Close, Connect, Notifier, Output, Settings, Shown, Trigger, wire};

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
        let request = wire::post(shown, settings).to_string();
        Box::pin(async move {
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
        let class = LoaderContext::Loader(&loader).load_class(
            env,
            jni_str!("chat.dirac.notifications.DiracNotifications"),
            true,
        )?;
        work(env, &class, &context)
    })
    .map_err(|error| error.to_string())
}
