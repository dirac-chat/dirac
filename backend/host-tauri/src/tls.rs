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

/// Hands the verifier the Java VM and the application context
/// (`android.rs`), which the activity or the headless start gave the
/// process. Once is enough; a second call changes nothing.
pub(crate) fn init() -> Result<(), String> {
    let (Some(vm), Some(context)) = (crate::android::vm(), crate::android::context()) else {
        return Err("the app's Java VM is not known".to_owned());
    };
    vm.attach_current_thread(|env| -> Result<(), jni::errors::Error> {
        // The verifier keeps a global reference of its own, made from this
        // local one.
        let context = env.new_local_ref(context)?;
        rustls_platform_verifier::android::init_with_env(env, context)
    })
    .map_err(|error| error.to_string())
}
