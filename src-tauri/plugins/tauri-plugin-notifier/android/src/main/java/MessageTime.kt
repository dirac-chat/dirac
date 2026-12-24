package chat.dirac.notifications

/**
 * The time a message's notification shows: when the message was sent, which
 * can be hours before it is told (the phone was off, or its homeserver could
 * not be reached).
 */
internal object MessageTime {
  /**
   * How far back a notification is dated at most. Newer Androids refuse one
   * said to be two weeks old, and Dirac would try it again for good.
   */
  private const val OLDEST_MS = 7 * 24 * 60 * 60 * 1000L

  /**
   * The time for a message sent at `sent`, by its sender's homeserver, whose
   * clock may be ahead; `now` for one that does not say.
   */
  fun of(sent: Long?, now: Long): Long = order(sent, now).coerceAtLeast(now - OLDEST_MS)

  /** The time that places it among its room's messages, however long ago. */
  fun order(sent: Long?, now: Long): Long = (sent ?: now).coerceAtMost(now)
}
