package chat.dirac

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** What one drain came to. */
internal data class DiracDrained(
    /** Records the backend retired. */
    val retired: Int,
    /** Handovers that failed or took their whole budget. */
    val failed: Int,
    /** It stopped for want of time, with records not yet tried. */
    val outOfTime: Boolean,
)

internal object DiracPushDrain {
    const val WAKE_BUDGET_MS = 150_000L
    const val DRAIN_BUDGET_MS = 130_000L
    private const val PUSH_HANDOFF_BUDGET_MS = 45_000L
    private const val CALLBACK_HEADROOM_MS = 1_000L
    private const val MAX_CONCURRENT_ACCOUNTS = 4

    /**
     * Hands queued pushes to the backend: one at a time per account, up to
     * four accounts at once, each account taking its next push as soon as the
     * previous one returns, so a slow or failing account holds no other.
     * A push the backend retires goes from the queue; one that fails stays,
     * in its place, and is not tried again in this run (`skipped`, kept
     * across the drains of one run). Nothing is dropped for failing.
     */
    suspend fun drain(
        store: DiracPendingPushes,
        remainingMs: () -> Long,
        skipped: MutableSet<String> = mutableSetOf(),
        acknowledged: (DiracPendingPush) -> Unit = {},
        handover: suspend (DiracPendingPush, Long) -> Boolean,
    ): DiracDrained = coroutineScope {
        val busy = mutableSetOf<String>()
        val done = Channel<Pair<DiracPendingPush, Boolean?>>(Channel.UNLIMITED)
        var running = 0
        var retired = 0
        var failed = 0
        var stopped = false
        while (true) {
            if (remainingMs() <= CALLBACK_HEADROOM_MS) stopped = true
            if (!stopped) {
                for (item in store.ready(busy, skipped).take(MAX_CONCURRENT_ACCOUNTS - running)) {
                    busy.add(item.payload.tag)
                    running += 1
                    launch { done.send(item to attempt(item, remainingMs, handover)) }
                }
            }
            if (running == 0) break
            val (item, handled) = done.receive()
            running -= 1
            busy.remove(item.payload.tag)
            when (handled) {
                true -> {
                    store.acknowledge(item)
                    acknowledged(item)
                    retired += 1
                }
                false -> {
                    skipped.add(item.key)
                    failed += 1
                }
                // A worker running out of budget gives the push a fresh run
                // without counting it as failed.
                null -> stopped = true
            }
        }
        DiracDrained(retired, failed, stopped && store.ready(emptySet(), skipped).isNotEmpty())
    }

    /** True: retired; false: failed; null: no time left for a whole attempt. */
    private suspend fun attempt(
        item: DiracPendingPush,
        remainingMs: () -> Long,
        handover: suspend (DiracPendingPush, Long) -> Boolean,
    ): Boolean? {
        val budget = minOf(PUSH_HANDOFF_BUDGET_MS, remainingMs())
        if (budget <= CALLBACK_HEADROOM_MS) return null
        return when (withTimeoutOrNull(budget) { handover(item, budget - CALLBACK_HEADROOM_MS) }) {
            true -> true
            false -> false
            null -> if (budget == PUSH_HANDOFF_BUDGET_MS) false else null
        }
    }
}
