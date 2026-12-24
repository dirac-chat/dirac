package chat.dirac.notifications

/**
 * Android lists only so many notifications of one app and drops each further
 * one without a word: the message of one room more would never show, and its
 * push would be tried again and again. The rooms whose newest message is
 * oldest give way instead; what they said is unread in the app as before.
 */
internal object Crowd {
  /** How many notifications of an app Android lists, by its version: twice as many since Android 12. */
  fun androidLists(sdk: Int): Int = if (sdk >= 31) 50 else 25

  /** A notification Android lists: of when it is, and whether it is a room's, which may give way. */
  data class Shown(val tag: String, val id: Int, val time: Long, val room: Boolean)

  /** Which of `listed` give way before `tag` and `id` is posted. */
  fun goes(listed: List<Shown>, tag: String, id: Int, sdk: Int): List<Pair<String, Int>> {
    if (listed.any { it.tag == tag && it.id == id }) return emptyList()
    // With room for the new one and for its group's summary, which comes after it.
    val stay = androidLists(sdk) - 2
    return listed.filter { it.room }
      .sortedBy { it.time }
      .take((listed.size - stay).coerceAtLeast(0))
      .map { it.tag to it.id }
  }
}
