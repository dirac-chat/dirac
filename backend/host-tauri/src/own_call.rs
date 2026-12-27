//! An experiment (feature `own-calls`, never in a release): the native
//! methods of `chat.dirac.owncalls.OwnCallNative`
//! (`src-tauri/plugins/tauri-plugin-own-calls`), between the backend's side
//! of a call (`dirac_core::own_call`) and the media side in Kotlin. Keys and
//! tokens go from here to there and nowhere else: never through the page,
//! never into the log.

use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicI64, Ordering},
    },
};

use dirac_core::own_call::{Begin, Media, OwnCall, ToMedia};
use dirac_protocol::BackendError;
use jni::{
    Env, EnvUnowned, JValue,
    errors::ThrowRuntimeExAndDefault,
    jni_sig, jni_str,
    objects::{Global, JByteArray, JClass, JObject, JString},
    sys::{jboolean, jint, jlong},
};

use crate::process;

/// A call by the number Kotlin knows it by. None while it starts.
static CALLS: LazyLock<Mutex<HashMap<i64, Option<OwnCall>>>> = LazyLock::new(Mutex::default);
static NEXT: AtomicI64 = AtomicI64::new(1);

/// The number of a media server's connection. They count up from one within a
/// call, so none is ever too large for Kotlin's Int.
fn number(server: u32) -> JValue<'static> {
    JValue::Int(i32::try_from(server).unwrap_or(i32::MAX))
}

/// Names for Kotlin, as a JSON array: a name can hold anything.
fn listed(names: &[String]) -> String {
    serde_json::to_string(names).unwrap_or_else(|_| "[]".to_owned())
}

/// Tells Kotlin, on whichever thread this is; its side hands it on.
fn tell(hears: &Global<JObject<'static>>, told: ToMedia) -> jni::errors::Result<()> {
    let Some(vm) = crate::android::vm() else {
        return Ok(());
    };
    vm.attach_current_thread(|env: &mut Env| -> jni::errors::Result<()> {
        let done = match told {
            ToMedia::Connect {
                server,
                url,
                token,
                publish,
                encrypted,
                elsewhere,
            } => {
                let (url, token) = (env.new_string(url)?, env.new_string(&*token)?);
                env.call_method(
                    hears,
                    jni_str!("connect"),
                    jni_sig!("(ILjava/lang/String;Ljava/lang/String;ZZZ)V"),
                    &[
                        number(server),
                        JValue::Object(&url),
                        JValue::Object(&token),
                        JValue::Bool(publish),
                        JValue::Bool(encrypted),
                        JValue::Bool(elsewhere),
                    ],
                )
            }
            ToMedia::Close { server } => env.call_method(
                hears,
                jni_str!("close"),
                jni_sig!("(I)V"),
                &[number(server)],
            ),
            ToMedia::OwnKey { index, key } => {
                let key = env.byte_array_from_slice(&key)?;
                env.call_method(
                    hears,
                    jni_str!("ownKey"),
                    jni_sig!("(I[B)V"),
                    &[JValue::Int(index.into()), JValue::Object(&key)],
                )
            }
            ToMedia::UseOwnKey { index } => env.call_method(
                hears,
                jni_str!("useOwnKey"),
                jni_sig!("(I)V"),
                &[JValue::Int(index.into())],
            ),
            ToMedia::PeerKey {
                identities,
                index,
                key,
            } => {
                let identities = env.new_string(listed(&identities))?;
                let key = env.byte_array_from_slice(&key)?;
                env.call_method(
                    hears,
                    jni_str!("peerKey"),
                    jni_sig!("(Ljava/lang/String;I[B)V"),
                    &[
                        JValue::Object(&identities),
                        JValue::Int(index.into()),
                        JValue::Object(&key),
                    ],
                )
            }
            ToMedia::Peers { server, identities } => {
                let all: Vec<String> = identities.into_iter().flatten().collect();
                let all = env.new_string(listed(&all))?;
                env.call_method(
                    hears,
                    jni_str!("peers"),
                    jni_sig!("(ILjava/lang/String;)V"),
                    &[number(server), JValue::Object(&all)],
                )
            }
            ToMedia::People(people) => {
                let all = serde_json::to_string(&people).unwrap_or_else(|_| "[]".to_owned());
                let all = env.new_string(all)?;
                env.call_method(
                    hears,
                    jni_str!("people"),
                    jni_sig!("(Ljava/lang/String;)V"),
                    &[JValue::Object(&all)],
                )
            }
            ToMedia::Ringing(on) => env.call_method(
                hears,
                jni_str!("ringing"),
                jni_sig!("(Z)V"),
                &[JValue::Bool(on)],
            ),
            ToMedia::Reaction {
                user_id,
                device_id,
                emoji,
            } => {
                let who = env.new_string(format!("{user_id}|{device_id}"))?;
                let emoji = env.new_string(emoji)?;
                env.call_method(
                    hears,
                    jni_str!("reaction"),
                    jni_sig!("(Ljava/lang/String;Ljava/lang/String;)V"),
                    &[JValue::Object(&who), JValue::Object(&emoji)],
                )
            }
            ToMedia::Step { what } => {
                let what = env.new_string(what)?;
                env.call_method(
                    hears,
                    jni_str!("step"),
                    jni_sig!("(Ljava/lang/String;)V"),
                    &[JValue::Object(&what)],
                )
            }
            ToMedia::Ended { why, code } => {
                let code = code.and_then(|code| serde_json::to_value(code).ok());
                let code = code.as_ref().and_then(|code| code.as_str());
                let (why, code) = (env.new_string(why)?, env.new_string(code.unwrap_or(""))?);
                env.call_method(
                    hears,
                    jni_str!("ended"),
                    jni_sig!("(Ljava/lang/String;Ljava/lang/String;)V"),
                    &[JValue::Object(&why), JValue::Object(&code)],
                )
            }
        };
        if done.is_err() {
            env.exception_clear();
        }
        done.map(|_| ())
    })
}

/// `OwnCallNative.start(account, room, begin, hears)`: joins the call of a
/// room with an account of this process's backend, as `begin` says (the JSON
/// of `Begin`), and tells `hears`. The number of the call.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_start<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    account: JString<'local>,
    room: JString<'local>,
    begin: JString<'local>,
    hears: JObject<'local>,
) -> jlong {
    env.with_env(|env| -> Result<jlong, jni::errors::Error> {
        let account = account.try_to_string(env)?;
        let room = room.try_to_string(env)?;
        let begin = begin.try_to_string(env)?;
        let hears = Arc::new(env.new_global_ref(&hears)?);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        CALLS.lock().unwrap().insert(id, None);
        let media: Media = Arc::new(move |told| {
            if let Err(error) = tell(&hears, told) {
                tracing::warn!(%error, "the call's media side was not told");
            }
        });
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
                    process::set_call(Some(&account));
                    // Closed meanwhile: the call goes with it.
                    if let Some(place) = CALLS.lock().unwrap().get_mut(&id) {
                        *place = Some(call);
                    }
                }
                Err(error) => media(ToMedia::Ended {
                    why: error.message,
                    code: Some(error.code),
                }),
            }
        });
        Ok(id)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `OwnCallNative.isPublic(address)`: whether the address, in its four or
/// sixteen bytes, is on the public internet, by the rule the backend's own
/// requests follow.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_isPublic<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    address: JByteArray<'local>,
) -> jboolean {
    env.with_env(|env| -> Result<jboolean, jni::errors::Error> {
        let bytes = env.convert_byte_array(&address)?;
        let ip = <[u8; 4]>::try_from(bytes.as_slice())
            .map(IpAddr::from)
            .or_else(|_| <[u8; 16]>::try_from(bytes.as_slice()).map(IpAddr::from));
        Ok(ip.is_ok_and(dirac_core::is_public_address))
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

fn with_call(id: jlong, act: impl FnOnce(&OwnCall)) {
    if let Some(Some(call)) = CALLS.lock().unwrap().get(&id) {
        act(call);
    }
}

/// `OwnCallNative.connected(call, server)`: that connection is up.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_connected<'local>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    call: jlong,
    server: jint,
) {
    with_call(call, |call| call.connected(server.unsigned_abs()));
}

/// `OwnCallNative.lost(call, server)`: that connection is gone for good;
/// `connect` follows, under another number.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_lost<'local>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    call: jlong,
    server: jint,
) {
    with_call(call, |call| call.lost(server.unsigned_abs()));
}

/// `OwnCallNative.hand(call, up)`: raises this device's hand, or lowers it.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_hand<'local>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    call: jlong,
    up: jboolean,
) {
    with_call(call, |call| call.hand(up));
}

/// `OwnCallNative.react(call, emoji, name)`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_react<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    call: jlong,
    emoji: JString<'local>,
    name: JString<'local>,
) {
    env.with_env(|env| -> Result<(), jni::errors::Error> {
        let (emoji, name) = (emoji.try_to_string(env)?, name.try_to_string(env)?);
        with_call(call, |call| call.react(emoji, name));
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>();
}

/// `OwnCallNative.hangUp(call)`: leaves; `ended` follows.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_hangUp<'local>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    call: jlong,
) {
    with_call(call, OwnCall::hang_up);
}

/// `OwnCallNative.close(call)`: lets go of the call, over or not.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_owncalls_OwnCallNative_close<'local>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    call: jlong,
) {
    let call = CALLS.lock().unwrap().remove(&call);
    if call.is_some() {
        process::set_call(None);
    }
}
