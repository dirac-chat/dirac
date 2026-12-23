package chat.dirac.notifications

/**
 * Android lists at most fifty notifications of one app and drops each
 * further one without a word: the message of one room more would never show,
 * and its push would be tried again and again. The rooms told of longest ago
 * give way instead; what they said is unread in the app as before.
 */
internal object Crowd {
  /** How many notifications of an app Android lists. */
  const val ANDROID_LISTS = 50

  // Room for the new one and for its group's summary, which comes after it.
  private const val STAY = ANDROID_LISTS - 2

  /** A notification Android lists; `room`: a room's, which may give way. */
  data class Shown(val tag: String, val id: Int, val postTime: Long, val room: Boolean)

  /** Which of `listed` give way before `tag` and `id` is posted. */
  fun goes(listed: List<Shown>, tag: String, id: Int): List<Pair<String, Int>> {
    if (listed.any { it.tag == tag && it.id == id }) return emptyList()
    return listed.filter { it.room }
      .sortedBy { it.postTime }
      .take((listed.size - STAY).coerceAtLeast(0))
      .map { it.tag to it.id }
  }
}
