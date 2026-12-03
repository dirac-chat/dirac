//! HTTPS on Android.
//!
//! The backend's HTTP client checks certificates with
//! `rustls-platform-verifier`, which on Android hands each chain to the
//! system's own verifier, so the app trusts what the device trusts,
//! certificate authorities the user installed included. It reaches that
//! verifier through a small Kotlin component that
//! `scripts/prepare-android.mjs` adds to the app, and needs the Java VM and the
//! application's context before the first connection: without them every
//! https request panics inside the verifier.

use jni::{
    JavaVM,
    objects::{Global, JObject},
    sys::jobject,
};

/// Hands the verifier the Java VM and the application context, which tao
/// registers with `ndk-context` when the activity is created, before Tauri
/// runs any plugin's setup.
pub(crate) fn init() -> Result<(), String> {
    let android = ndk_context::android_context();
    // SAFETY: the pointer tao registered for this process's Java VM, which
    // lives as long as the process.
    let vm = unsafe { JavaVM::from_raw(android.vm().cast()) };
    vm.attach_current_thread(|env| -> Result<(), jni::errors::Error> {
        let raw: jobject = android.context().cast();
        // SAFETY: a global reference to the application context that tao
        // owns and never deletes while the process runs. It is borrowed as
        // such, not taken over: `as_cast_raw` is the API for a reference
        // this code does not own, local or global.
        let global = unsafe { env.as_cast_raw::<Global<JObject<'static>>>(&raw)? };
        // The verifier keeps a global reference of its own, made from this
        // local one.
        let context = env.new_local_ref(&*global)?;
        rustls_platform_verifier::android::init_with_env(env, context)
    })
    .map_err(|error| error.to_string())
}
