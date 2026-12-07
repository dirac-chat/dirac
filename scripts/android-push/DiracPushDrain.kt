package chat.dirac

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeoutOrNull

internal object DiracPushDrain {
    const val WAKE_BUDGET_MS = 150_000L
    const val DRAIN_BUDGET_MS = 130_000L
    private const val PUSH_HANDOFF_BUDGET_MS = 45_000L
    private const val CALLBACK_HEADROOM_MS = 1_000L
    private const val MAX_CONCURRENT_ACCOUNTS = 4
    internal const val MAX_FAILURES = 5

    suspend fun drain(
        store: DiracPendingPushes,
        remainingMs: () -> Long,
        acknowledged: (DiracPendingPush) -> Unit = {},
        discarded: (DiracPendingPush) -> Unit = {},
        handover: suspend (DiracPendingPush, Long) -> Boolean,
    ): Boolean {
        val blocked = mutableSetOf<String>()
        while (remainingMs() > 0) {
            val wave = store.wave(MAX_CONCURRENT_ACCOUNTS, blocked)
            if (wave.isEmpty()) return blocked.isEmpty()
            val outcomes = coroutineScope {
                wave.map { item ->
                    async {
                        val budget = minOf(PUSH_HANDOFF_BUDGET_MS, remainingMs())
                        if (budget <= CALLBACK_HEADROOM_MS) return@async false
                        val handled = withTimeoutOrNull(budget) {
                            handover(item, budget - CALLBACK_HEADROOM_MS)
                        }
                        when {
                            handled == true -> {
                                store.acknowledge(item)
                                acknowledged(item)
                                true
                            }
                            handled == false || budget == PUSH_HANDOFF_BUDGET_MS -> {
                                if (store.recordFailure(item, MAX_FAILURES)) {
                                    false
                                } else {
                                    discarded(item)
                                    true
                                }
                            }
                            // A worker running out of budget gives the push a
                            // fresh batch without spending a delivery attempt.
                            else -> false
                        }
                    }
                }.awaitAll()
            }
            // Keep order within each account, including when a read clear follows
            // an event. Other accounts can proceed while a failing one waits.
            wave.zip(outcomes).forEach { (item, handled) ->
                if (!handled) blocked.add(item.payload.tag)
            }
        }
        return false
    }
}
