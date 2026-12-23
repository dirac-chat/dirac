package chat.dirac.notifications

/** The tap on a notification an intent brought the activity; `id` tells it from others ([TapsTaken]). */
internal class OfferedTap private constructor(val id: String?) {
  companion object {
    /**
     * Null when the intent brings none, or its extras cannot be read: then it
     * only opens the app.
     */
    fun read(action: String?, extra: (String) -> String?): OfferedTap? = try {
      if (action != DiracNotifications.ACTION_OPEN || extra(DiracNotifications.EXTRA_ACCOUNT) == null) null
      else OfferedTap(extra(DiracNotifications.EXTRA_TAP_ID))
    } catch (error: RuntimeException) {
      null
    }
  }
}
