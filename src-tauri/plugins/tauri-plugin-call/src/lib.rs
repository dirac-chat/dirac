//! What the app's shell keeps going for a call that runs in the page.
//!
//! The page tells the state of its call (`set_call`, `end_call`). On iOS
//! `ios.rs` hands it to the system's call screen. On Android the Kotlin
//! plugin in `android/` runs a foreground service for it and tells the page
//! what the user asked for in the notification (`asked`) and where the sound
//! goes (`outputs`). A page that starts to load has no call: the one of the
//! page before ends here, whatever became of that page.

use tauri::{
    plugin::{Builder, TauriPlugin},
    webview::PageLoadEvent,
    Runtime,
};
#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

#[cfg(target_os = "ios")]
mod ios;

/// The Kotlin plugin.
#[cfg(target_os = "android")]
struct Calls<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("call");
    #[cfg(target_os = "ios")]
    let builder = ios::commands(builder);
    builder
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            app.manage(Calls(
                api.register_android_plugin("chat.dirac.calls", "CallPlugin")?,
            ));
            #[cfg(target_os = "ios")]
            ios::set_up();
            #[cfg(not(target_os = "android"))]
            let _ = (app, api);
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() != PageLoadEvent::Started {
                return;
            }
            // Runs on Android's main thread, which the Kotlin side answers
            // on: never waited for here.
            #[cfg(target_os = "android")]
            {
                let app = webview.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(calls) = app.try_state::<Calls<R>>() {
                        let _ = calls
                            .0
                            .run_mobile_plugin_async::<()>("pageStarted", ())
                            .await;
                    }
                });
            }
            #[cfg(target_os = "ios")]
            ios::page_started();
            #[cfg(not(target_os = "android"))]
            let _ = webview;
        })
        .build()
}
