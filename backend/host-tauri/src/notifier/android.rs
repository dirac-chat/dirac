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
            let posted = blocking(move || {
                call(|env, class, context| {
                    let json = env.new_string(&request)?;
                    env.call_static_method(
                        class,
                        jni_str!("post"),
                        jni_sig!("(Landroid/content/Context;Ljava/lang/String;)Z"),
                        &[JValue::Object(context), JValue::Object(&json)],
                    )?
                    .z()
                })
            })
            .await?;
            if posted {
                Ok(())
            } else {
                Err("the app may not post notifications".to_owned())
            }
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, ()> {
        let request = wire::cancel(close).to_string();
        Box::pin(async move {
            let done = blocking(move || {
                call(|env, class, context| {
                    let json = env.new_string(&request)?;
                    env.call_static_method(
                        class,
                        jni_str!("cancel"),
                        jni_sig!("(Landroid/content/Context;Ljava/lang/String;)V"),
                        &[JValue::Object(context), JValue::Object(&json)],
                    )?;
                    Ok(())
                })
            })
            .await;
            if let Err(error) = done {
                tracing::warn!("notifications could not be closed: {error}");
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
