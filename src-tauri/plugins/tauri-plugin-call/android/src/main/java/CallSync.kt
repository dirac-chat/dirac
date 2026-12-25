package chat.dirac.calls

/**
 * Tells the backend whose call goes on while the app is off the screen: that
 * account goes on syncing (`backend/host-tauri/src/android.rs`).
 */
internal object CallSync {
  fun syncFor(account: String?) {
    try {
      nativeSyncFor(account)
    } catch (error: UnsatisfiedLinkError) {
      android.util.Log.e("DiracCall", "the backend does not hear of the call", error)
    }
  }

  @JvmStatic private external fun nativeSyncFor(account: String?)
}
