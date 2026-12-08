package chat.dirac.notifications

/**
 * The taps on notifications the page has taken, by the ID each tap's intent
 * carries, kept across runs: Android recreates a task from the intent that
 * started it, so a task a notification started comes back from the launcher,
 * after its process ended, with that old tap as its launch intent. A tap
 * taken once is not taken again.
 */
internal class TapsTaken(
  private val read: () -> String?,
  private val write: (String) -> Unit,
  private val keep: Int = KEEP,
) {
  fun taken(id: String): Boolean = id in ids()

  fun take(id: String) {
    write(((ids() - id) + id).takeLast(keep).joinToString("\n"))
  }

  private fun ids(): List<String> = read()?.split('\n')?.filter { it.isNotEmpty() }.orEmpty()

  companion object {
    /** More than the notifications that can stand at once. */
    const val KEEP = 64
  }
}
