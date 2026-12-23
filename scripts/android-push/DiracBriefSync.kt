package chat.dirac

import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The syncs a run of the push worker has the backend make once every push is
 * handled, so that the app opens on what they told of. One for each account
 * a push of a message came for, or whose oldest pushes were collapsed; none
 * for a push that only says what was read, and none that is tried again
 * because it failed: the next push or the app's opening does that.
 */
internal class DiracBriefSync(
    /**
     * Has the backend sync the account of this tag for at most so many
     * milliseconds. False when a newer push cut it short.
     */
    private val sync: suspend (tag: String, budgetMs: Long) -> Boolean,
    /** Ends what the backend still does of it. */
    private val end: () -> Unit,
) {
    private val owed = LinkedHashSet<String>()
    private val asked = AtomicBoolean(false)

    /** The backend is done with this push. */
    fun handled(item: DiracPendingPush) {
        if (item.isEvent || item.isCatchUp) owed.add(item.payload.tag)
    }

    val hasNone: Boolean get() = owed.isEmpty()

    /**
     * Syncs one account after the other. True when a push arrived meanwhile:
     * it is handed over first, and what is left is synced after it. (A push
     * that only counts leaves the backend's sync running, which the next
     * call then waits for.)
     */
    suspend fun run(arrivals: ReceiveChannel<Unit>, remainingMs: () -> Long): Boolean {
        while (true) {
            // Told of before this began: perhaps handled already.
            if (arrivals.tryReceive().isSuccess) return true
            val tag = owed.firstOrNull() ?: return false
            val budget = minOf(BUDGET_MS, remainingMs() - HEADROOM_MS)
            if (budget <= 0) return false
            asked.set(true)
            val done = coroutineScope {
                val syncing = async { withTimeoutOrNull(budget + HEADROOM_MS) { sync(tag, budget) } ?: true }
                select<Boolean?> {
                    syncing.onAwait { it }
                    arrivals.onReceive { null }
                }.also { syncing.cancel() }
            }
            // Null and false: a push is here, or on its way.
            if (done != true) return true
            owed.remove(tag)
        }
    }

    /** The run is over: Android's time for it is, or nothing is left. */
    fun close() {
        if (asked.getAndSet(false)) end()
    }

    companion object {
        /** As long as the backend takes at most (`push::BRIEF_SYNC_BUDGET`). */
        const val BUDGET_MS = 10_000L
        private const val HEADROOM_MS = 1_000L
    }
}
