//! The backend's way in from Kotlin on Android: the native methods of
//! `chat.dirac.backend.DiracBackend` (`scripts/prepare-android-backend.mjs`),
//! which a push service, a receiver or a worker calls with or without an
//! activity.

use jni::{
    EnvUnowned,
    errors::ThrowRuntimeExAndDefault,
    objects::{JClass, JObject, JString},
    sys::{jboolean, jint},
};

/// `DiracBackend.nativeStart(context, dataDir, identifier)`: makes sure the
/// backend runs in this process. False when it cannot run here.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeStart<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    _context: JObject<'local>,
    _data_dir: JString<'local>,
    _identifier: JString<'local>,
) -> jboolean {
    env.with_env(|_env| -> Result<bool, jni::errors::Error> {
        tracing::warn!("the backend does not start without a window yet");
        Ok(false)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativePush(tag, roomId, eventId, unread, highPriority,
/// done)`: one push for one account. `unread` is -1 when the push gave no
/// count; `event_id` and `done` may be null.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativePush<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    _tag: JString<'local>,
    _room_id: JString<'local>,
    _event_id: JString<'local>,
    _unread: jint,
    _high_priority: jboolean,
    _done: JObject<'local>,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        tracing::warn!("pushes are not handled yet");
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `DiracBackend.nativeSetPushToken(platform, token)`: this install's push
/// token, or null when the platform took it back.
#[unsafe(no_mangle)]
pub extern "system" fn Java_chat_dirac_backend_DiracBackend_nativeSetPushToken<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    _platform: JString<'local>,
    _token: JString<'local>,
) {
    env.with_env(|_env| -> Result<(), jni::errors::Error> {
        tracing::warn!("push tokens are not handled yet");
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
