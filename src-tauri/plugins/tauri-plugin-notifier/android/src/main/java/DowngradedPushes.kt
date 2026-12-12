package chat.dirac.notifications

/**
 * The pushes Android delivered at a lower priority than they were sent with,
 * which it does to an app whose high-priority pushes too seldom end in a
 * notification; such a push can come late to a phone that sleeps. Kept are
 * how many there were and when the latest came, and nothing of the pushes
 * themselves. Across runs, as most come while no page is open: Copy
 * Diagnostics reads them.
 */
internal class DowngradedPushes(
  private val read: () -> String?,
  private val write: (String) -> Unit,
  private val keep: Int = KEEP,
) {
  /** How many there were, and when the latest of them came, oldest first. */
  data class Noted(val count: Long, val times: List<Long>)

  fun note(now: Long) {
    val before = noted()
    write((listOf(before.count + 1) + (before.times + now).takeLast(keep)).joinToString(" "))
  }

  fun noted(): Noted {
    val numbers = read()?.split(' ')?.mapNotNull { it.toLongOrNull() }.orEmpty()
    return Noted(numbers.firstOrNull() ?: 0, numbers.drop(1))
  }

  companion object {
    /** Weeks of them, were one lowered every hour. */
    const val KEEP = 500

    /** Whether a push sent at `sent` came at less, as Firebase numbers priorities. */
    fun lowered(sent: Int, came: Int): Boolean = sent == HIGH && came != HIGH

    // RemoteMessage.PRIORITY_HIGH, which this module does not know.
    private const val HIGH = 1
  }
}
