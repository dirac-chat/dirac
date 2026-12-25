package chat.dirac.calls

import android.media.AudioManager

/**
 * Whether a phone call holds the page's call: one that is taken does, until
 * it ends; a phone that only rings does not. Dirac cannot put the phone call
 * on hold, and both would share the microphone, so nothing goes on sooner.
 * [ask] hears how it is as a call begins, since the page may come from one
 * that was held, and then of each change once. Main thread only.
 */
internal class PhoneHold(private val ask: (Calls.Ask) -> Unit) {
  var held = false
    private set

  /** A call begins, with the audio mode Android has now. */
  fun begin(mode: Int) {
    held = mode == AudioManager.MODE_IN_CALL
    tell()
  }

  /** The audio mode Android has now. */
  fun mode(mode: Int) {
    val on = when (mode) {
      // Also while the user has the phone call itself on hold.
      AudioManager.MODE_IN_CALL -> true
      AudioManager.MODE_NORMAL, AudioManager.MODE_IN_COMMUNICATION -> false
      // It rings, alone or beside a phone call that is on hold: neither the
      // start of one nor the end.
      else -> held
    }
    if (on == held) return
    held = on
    tell()
  }

  private fun tell() = ask(if (held) Calls.Ask.HOLD else Calls.Ask.RESUME)
}
