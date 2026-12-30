//! The plugin's commands on iOS. The Swift part (`../ios`) is in the app and
//! not in this library: it is found by its name, and calls the C functions
//! here and in `own_call_ios.rs` of the backend's host (`OwnCalls.h`).

use std::{
    collections::HashMap,
    ffi::{c_char, CStr},
    sync::Mutex,
};

use dirac_host_tauri::own_call_ios::media_side;
use objc2::msg_send;
use objc2_foundation::NSString;
use serde_json::Value;
use tauri::{ipc::Channel, plugin::Builder, webview::PageLoadEvent, Runtime};

/// The page's way to the pictures under it, the same as Android's message
/// listener: `web/src/app/features/own-call/pictures.ts`.
const PAGE: &str = "(() => {
  if (window !== window.top || window.__diracCallPictures) return;
  const listeners = new Set();
  Object.defineProperty(window, '__diracCallPictures', {
    value: Object.freeze({
      // Looked up late: the native side may come after the page has begun.
      postMessage: (message) => window.webkit.messageHandlers.diracCallPictures.postMessage(message),
      addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener); },
      removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener); },
      hear: (data) => listeners.forEach((listener) => listener({ data })),
    }),
  });
})();";

/// The page's listeners, by their event.
static LISTENERS: Mutex<Option<HashMap<String, HashMap<u32, Channel<Value>>>>> = Mutex::new(None);

fn listeners<T>(act: impl FnOnce(&mut HashMap<String, HashMap<u32, Channel<Value>>>) -> T) -> T {
    let mut all = LISTENERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    act(all.get_or_insert_with(HashMap::new))
}

/// Tells the page's listeners of `event` the JSON `news`.
///
/// # Safety
/// Both are texts that end in a zero byte.
#[no_mangle]
pub unsafe extern "C" fn dirac_own_call_tell_page(event: *const c_char, news: *const c_char) {
    if event.is_null() || news.is_null() {
        return;
    }
    // SAFETY: the caller's word.
    let (event, news) = unsafe { (CStr::from_ptr(event), CStr::from_ptr(news)) };
    let Ok(news) = serde_json::from_slice::<Value>(news.to_bytes()) else {
        return;
    };
    listeners(|all| {
        let Some(hears) = all.get(event.to_string_lossy().as_ref()) else {
            return;
        };
        for one in hears.values() {
            let _ = one.send(news.clone());
        }
    });
}

#[tauri::command]
fn register_listener(event: String, handler: Channel<Value>) {
    listeners(|all| all.entry(event).or_default().insert(handler.id(), handler));
}

#[tauri::command]
fn remove_listener(event: String, channel_id: u32) {
    listeners(|all| all.get_mut(&event).map(|hears| hears.remove(&channel_id)));
}

/// `EngineStart` of the page's `engine.ts`, which Swift reads.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn start(
    call: String,
    account: String,
    room_id: String,
    begin: String,
    microphone: bool,
    camera: bool,
    sound: bool,
    held: bool,
    blur: bool,
) -> Result<(), String> {
    let side = media_side().ok_or("this app has no calls of its own")?;
    let start = serde_json::json!({
        "call": call, "account": account, "roomId": room_id, "begin": begin,
        "microphone": microphone, "camera": camera, "sound": sound, "held": held, "blur": blur,
    });
    let start = NSString::from_str(&start.to_string());
    // SAFETY: `start(_:)` of OwnCalls.swift.
    let _: () = unsafe { msg_send![side, start: &*start] };
    Ok(())
}

/// `Asked` of the page's `engine.ts`; what it does not name stays.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn ask(
    call: String,
    what: String,
    on: Option<bool>,
    person: Option<String>,
    volume: Option<f64>,
    emoji: Option<String>,
    name: Option<String>,
    mutes: Option<u32>,
) {
    let Some(side) = media_side() else { return };
    let asked = serde_json::json!({
        "call": call, "what": what, "on": on, "person": person,
        "volume": volume, "emoji": emoji, "name": name, "mutes": mutes,
    });
    let asked = NSString::from_str(&asked.to_string());
    let what = NSString::from_str(&what);
    // SAFETY: `ask(_:what:on:)` of OwnCalls.swift.
    let _: () = unsafe { msg_send![side, ask: &*asked, what: &*what, on: on.unwrap_or(false)] };
}

pub fn set_up<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder
        .invoke_handler(tauri::generate_handler![
            start,
            ask,
            register_listener,
            remove_listener
        ])
        .js_init_script(PAGE)
        .setup(|_, _| {
            dirac_host_tauri::ios_callkit::on_own_call(|what| {
                // SAFETY: `system(_:)` of OwnCalls.swift, on the main thread.
                media_side().is_some_and(|side| unsafe {
                    msg_send![side, system: &*NSString::from_str(what)]
                })
            });
            dirac_host_tauri::ios_callkit::on_own_hush(|what, begins| {
                if let Some(side) = media_side() {
                    // SAFETY: `hush(_:begins:)` of OwnCalls.swift, on any thread.
                    let _: () = unsafe {
                        msg_send![side, hush: &*NSString::from_str(what), begins: begins]
                    };
                }
            });
            dirac_host_tauri::ios_callkit::on_sound(|active| {
                if let Some(side) = media_side() {
                    // SAFETY: `sound(_:)` of OwnCalls.swift.
                    let _: () = unsafe { msg_send![side, sound: active] };
                }
            });
            Ok(())
        })
        .on_webview_ready(|webview| {
            let set = webview.with_webview(|webview| {
                let web: *mut objc2::runtime::AnyObject = webview.inner().cast();
                if let Some(side) = media_side() {
                    // SAFETY: `webView(_:)` of OwnCalls.swift, with Tauri's
                    // WKWebView, on the main thread.
                    let _: () = unsafe { msg_send![side, webView: web] };
                }
            });
            if let Err(error) = set {
                eprintln!("the pictures of calls have no page: {error}");
            }
        })
        .on_page_load(|_, payload| {
            if payload.event() != PageLoadEvent::Started {
                return;
            }
            listeners(HashMap::clear);
            if let Some(side) = media_side() {
                // SAFETY: `pageStarted()` of OwnCalls.swift.
                let _: () = unsafe { msg_send![side, pageStarted] };
            }
        })
}
