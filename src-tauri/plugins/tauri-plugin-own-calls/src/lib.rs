//! Dirac's own calls on Android and iOS, in test builds only: a call without
//! Element Call. The Kotlin plugin in `android/`, and the Swift part in `ios/`,
//! have the media and show the pictures under the page; they talk to the
//! backend through `dirac_host_tauri`'s native methods. Android's test screen
//! is started from a computer (`web/tests/own-call/`).

#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, webview::PageLoadEvent, Manager};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
mod ios;

/// The Kotlin plugin.
#[cfg(target_os = "android")]
struct OwnCalls<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    // The native methods Kotlin calls are in this crate.
    use dirac_host_tauri as _;
    let builder = Builder::new("own-calls");
    #[cfg(target_os = "android")]
    let builder = builder
        .setup(|app, api| {
            app.manage(OwnCalls(
                api.register_android_plugin("chat.dirac.owncalls", "OwnCallPlugin")?,
            ));
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() != PageLoadEvent::Started {
                return;
            }
            // Runs on Android's main thread, which the Kotlin side answers
            // on: never waited for here.
            let app = webview.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Some(calls) = app.try_state::<OwnCalls<R>>() {
                    let _ = calls
                        .0
                        .run_mobile_plugin_async::<()>("pageStarted", ())
                        .await;
                }
            });
        });
    #[cfg(target_os = "ios")]
    let builder = ios::set_up(builder);
    builder.build()
}
