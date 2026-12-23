package chat.dirac.notifications

/** How many messages of a room a notification says are new. */
internal object Unread {
  /**
   * `counted`: what the push or the app counted. While the app does not run
   * that number can stand still or be missing: the `shown` messages of the
   * room's notification are new at the least.
   */
  fun of(counted: Int, shown: Int): Int = maxOf(counted, shown, 1)

  /** What a lock screen says that hides the messages themselves. */
  fun words(unread: Int): String = if (unread > 1) "$unread new messages" else "New message"
}
