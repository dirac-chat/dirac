package chat.dirac.notifications

/**
 * Hands notifications to Android one at a time and says whether Android has
 * them: a post counts only once Android lists that exact version, a removal
 * only once Android no longer lists it.
 *
 * Android drops the updates of an app that posts more than five a second
 * ("Shedding") and refuses posts past its limit per app, in both cases
 * without telling the app, and lists a post only a moment after it is made.
 * The backend takes a notification for shown, and retires the push that
 * brought it, once a post here returns true; so nothing waits in memory
 * after that, and a post Android did not take returns false and is tried
 * again.
 *
 * Callers serialize their calls (`DiracNotifications` holds its lock). The
 * Android calls are given as functions, so the logic runs on a plain JVM in
 * its tests.
 */
internal class PostGate<N>(
  /** Hands one notification, carrying `version`, to Android. */
  private val notify: (tag: String, id: Int, version: Long, notification: N) -> Unit,
  private val cancel: (tag: String, id: Int) -> Unit,
  /** What Android lists now: each notification's tag, ID and version (-1 for none). */
  private val listed: () -> List<Listed>,
  private val clock: () -> Long,
  private val sleep: (Long) -> Unit,
  private val gapMs: Long = GAP_MS,
  private val confirmMs: Long = CONFIRM_MS,
  firstVersion: Long = System.currentTimeMillis() shl 16,
) {
  data class Listed(val tag: String, val id: Int, val version: Long)

  private var lastPost = Long.MIN_VALUE / 2
  private var nextVersion = firstVersion

  /** Posts `notification` once the gap since the last post has passed; whether Android lists it. */
  fun post(tag: String, id: Int, notification: N, previousVersion: Long? = null): Boolean {
    val wait = lastPost + gapMs - clock()
    if (wait > 0) sleep(wait)
    if (previousVersion != null) {
      // The shade can dismiss a notification while an artwork update waits
      // out the gap. This update belongs only to the version it started on.
      val standing = try {
        listed().any { it.tag == tag && it.id == id && it.version == previousVersion }
      } catch (error: RuntimeException) {
        false
      }
      if (!standing) return false
    }
    lastPost = clock()
    val version = nextVersion++
    try {
      notify(tag, id, version, notification)
    } catch (error: RuntimeException) {
      return false
    }
    return until { now -> now.any { it.tag == tag && it.id == id && it.version == version } }
  }

  /** Removes these notifications; whether Android lists none of them any more. */
  fun withdraw(which: Collection<Pair<String, Int>>): Boolean {
    if (which.isEmpty()) return true
    for ((tag, id) in which) {
      try {
        cancel(tag, id)
      } catch (error: RuntimeException) {
        // Still listed, so not gone.
      }
    }
    return until { now -> now.none { (it.tag to it.id) in which } }
  }

  private fun until(done: (List<Listed>) -> Boolean): Boolean {
    val deadline = clock() + confirmMs
    while (true) {
      val now = try {
        listed()
      } catch (error: RuntimeException) {
        null
      }
      if (now != null && done(now)) return true
      if (clock() >= deadline) return false
      sleep(POLL_MS)
    }
  }

  companion object {
    const val GAP_MS = 300L
    const val CONFIRM_MS = 2_000L
    const val POLL_MS = 20L
  }
}
