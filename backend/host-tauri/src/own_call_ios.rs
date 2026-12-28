//! An experiment (feature `own-calls`, never in a release): between the
//! backend's side of a call (`dirac_core::own_call`) and the media side in
//! Swift (`src-tauri/plugins/tauri-plugin-own-calls/ios`), as `own_call.rs`
//! is on Android. Keys and tokens go from here to there and nowhere else:
//! never through the page, never into the log.
//!
//! Swift calls the C functions here (`OwnCalls.h`). Rust finds the Swift class
//! by its name and is not linked against it: an app without Swift's part has
//! no calls, and still starts.

use std::{
    collections::HashMap,
    ffi::{CStr, c_char},
    net::IpAddr,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicI64, Ordering},
    },
};

use dirac_core::own_call::{Begin, Media, OwnCall, ToMedia};
use dirac_protocol::BackendError;
use objc2::{msg_send, runtime::AnyClass};
use objc2_foundation::{NSData, NSString};
use serde_json::{Value, json};

use crate::process;

/// A call by the number Swift knows it by. None while it starts.
static CALLS: LazyLock<Mutex<HashMap<i64, Option<OwnCall>>>> = LazyLock::new(Mutex::default);
static NEXT: AtomicI64 = AtomicI64::new(1);

/// Swift's side, `OwnCalls.swift`.
pub fn media_side() -> Option<&'static AnyClass> {
    AnyClass::get(c"DiracOwnCalls")
}

/// What Swift is told: the event, the rest of it, and a key as its bytes.
fn told(told: ToMedia) -> (&'static str, Value, Option<Vec<u8>>) {
    match told {
        ToMedia::Connect {
            server,
            url,
            token,
            publish,
            encrypted,
            elsewhere,
        } => {
            let news = json!({
                "server": server, "url": url, "token": &*token,
                "publish": publish, "encrypted": encrypted, "elsewhere": elsewhere,
            });
            ("connect", news, None)
        }
        ToMedia::Close { server } => ("close", json!({ "server": server }), None),
        ToMedia::OwnKey { index, key } => ("ownKey", json!({ "index": index }), Some(key.to_vec())),
        ToMedia::UseOwnKey { index } => ("useOwnKey", json!({ "index": index }), None),
        ToMedia::PeerKey {
            identities,
            index,
            key,
        } => {
            let news = json!({ "identities": identities, "index": index });
            ("peerKey", news, Some(key.to_vec()))
        }
        ToMedia::Peers { server, identities } => {
            let all: Vec<String> = identities.into_iter().flatten().collect();
            (
                "peers",
                json!({ "server": server, "identities": all }),
                None,
            )
        }
        ToMedia::People(people) => ("people", json!(people), None),
        ToMedia::Ringing(on) => ("ringing", json!({ "on": on }), None),
        ToMedia::Reaction {
            user_id,
            device_id,
            emoji,
        } => {
            let news = json!({ "person": format!("{user_id}|{device_id}"), "emoji": emoji });
            ("reaction", news, None)
        }
        ToMedia::Step { what } => ("step", json!({ "what": what }), None),
        ToMedia::Ended { why, code } => {
            let code = code.and_then(|code| serde_json::to_value(code).ok());
            let code = code.unwrap_or_else(|| json!(""));
            ("ended", json!({ "why": why, "code": code }), None)
        }
    }
}

/// Tells Swift, on whichever thread this is; its side hands it on in order.
fn tell(call: i64, news: ToMedia) {
    let Some(side) = media_side() else {
        return tracing::warn!("this app has no media side for its calls");
    };
    let (event, news, key) = told(news);
    let event = NSString::from_str(event);
    let data = NSData::from_vec(news.to_string().into_bytes());
    let key = key.map(NSData::from_vec);
    // SAFETY: the signature of `tell(_:event:data:key:)` in OwnCalls.swift.
    unsafe {
        let _: () = msg_send![side, tell: call, event: &*event, data: &*data, key: key.as_deref()];
    }
}

/// # Safety
/// `text` is null or a text that ends in a zero byte.
unsafe fn text(text: *const c_char) -> String {
    if text.is_null() {
        return String::new();
    }
    // SAFETY: the caller's word.
    unsafe { CStr::from_ptr(text) }
        .to_string_lossy()
        .into_owned()
}

/// Joins the call of a room with an account of this process's backend, as
/// `begin` says (the JSON of `Begin`). The number of the call.
///
/// # Safety
/// All three are texts that end in a zero byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dirac_own_call_start(
    account: *const c_char,
    room: *const c_char,
    begin: *const c_char,
) -> i64 {
    // SAFETY: the caller's word.
    let (account, room, begin) = unsafe { (text(account), text(room), text(begin)) };
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    CALLS.lock().unwrap().insert(id, None);
    let media: Media = Arc::new(move |news| tell(id, news));
    tauri::async_runtime::spawn(async move {
        let started = async {
            let process = process::current()
                .ok_or_else(|| BackendError::unsupported("the backend does not run"))?;
            let backend = process.backend().await.map_err(BackendError::internal)?;
            let begin = serde_json::from_str::<Begin>(&begin)
                .map_err(|error| BackendError::bad_request(error.to_string()))?;
            backend.own_call(&account, room, begin, media.clone()).await
        };
        match started.await {
            Ok(call) => {
                // Closed meanwhile: the call goes with it.
                if let Some(place) = CALLS.lock().unwrap().get_mut(&id) {
                    *place = Some(call);
                    crate::ios::in_call(true);
                }
            }
            Err(error) => media(ToMedia::Ended {
                why: error.message,
                code: Some(error.code),
            }),
        }
    });
    id
}

fn with_call(id: i64, act: impl FnOnce(&OwnCall)) {
    if let Some(Some(call)) = CALLS.lock().unwrap().get(&id) {
        act(call);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_connected(call: i64, server: u32) {
    with_call(call, |call| call.connected(server));
}

/// That connection is gone for good; `connect` follows, under another number.
#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_lost(call: i64, server: u32) {
    with_call(call, |call| call.lost(server));
}

#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_hand(call: i64, up: bool) {
    with_call(call, |call| call.hand(up));
}

/// # Safety
/// Both are texts that end in a zero byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dirac_own_call_react(
    call: i64,
    emoji: *const c_char,
    name: *const c_char,
) {
    // SAFETY: the caller's word.
    let (emoji, name) = unsafe { (text(emoji), text(name)) };
    with_call(call, |call| call.react(emoji, name));
}

/// Leaves; `ended` follows.
#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_hang_up(call: i64) {
    with_call(call, OwnCall::hang_up);
}

/// Lets go of the call, over or not.
#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_close(call: i64) {
    let mut calls = CALLS.lock().unwrap();
    if calls.remove(&call).is_some() && calls.is_empty() {
        crate::ios::in_call(false);
    }
}

/// Whether the user is muted: 1 or 0, and less once nobody sends their sound.
#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_muted(muted: i32) {
    crate::ios_callkit::own_call_muted((muted >= 0).then_some(muted > 0));
}

/// The call is over, by the user or the others. Called on the main thread.
#[unsafe(no_mangle)]
pub extern "C" fn dirac_own_call_over(by_user: bool) {
    crate::ios_callkit::own_call_over(by_user);
}

/// Whether an address, in its four or sixteen bytes, is on the public
/// internet, by the rule the backend's own requests follow.
///
/// # Safety
/// `address` points to `length` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dirac_own_call_is_public(address: *const u8, length: usize) -> bool {
    if address.is_null() {
        return false;
    }
    // SAFETY: the caller's word.
    let bytes = unsafe { std::slice::from_raw_parts(address, length) };
    let ip = <[u8; 4]>::try_from(bytes)
        .map(IpAddr::from)
        .or_else(|_| <[u8; 16]>::try_from(bytes).map(IpAddr::from));
    ip.is_ok_and(dirac_core::is_public_address)
}

/// A line of Swift's for the app's log. It names no server, room or person.
///
/// # Safety
/// `line` is a text that ends in a zero byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dirac_own_call_log(line: *const c_char) {
    // SAFETY: the caller's word.
    let line = unsafe { text(line) };
    tracing::info!("own call: {line}");
}
