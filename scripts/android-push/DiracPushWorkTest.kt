package chat.dirac

import java.io.File
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DiracPushWorkTest {
    @get:Rule val folder = TemporaryFolder()

    private fun event(tag: String, id: Int) = DiracPushPayload(tag, "!room:example.test", "event-$id", 1)

    @Test
    fun recordsSurviveReopenAndOnlyAcknowledgedFilesGoAway() {
        val path = folder.newFolder()
        val firstStore = DiracPendingPushes(path)
        val first = firstStore.record(event("account", 1), true, 14)
        val clear = DiracPushPayload("account", null, null, 0)
        val second = firstStore.record(clear, false, 15)
        File(path, "${second.key}.tmp").writeText("incomplete")
        val reopened = DiracPendingPushes(path)
        assertEquals(listOf(first), reopened.wave(4, emptySet()))
        reopened.acknowledge(first)
        assertEquals(listOf(second), reopened.wave(4, emptySet()))
        val third = reopened.record(event("account", 3), false, 16)
        reopened.acknowledge(second)
        assertEquals(listOf(third), DiracPendingPushes(path).wave(4, emptySet()))
    }

    @Test
    fun drainsThirtyInOrderAndKeepsSingleAccountSequential() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        repeat(30) { store.record(event("account", it), true, it.toLong()) }
        val handled = mutableListOf<String?>()
        assertTrue(DiracPushDrain.drain(store, { 10_000 }) { item, budget ->
            assertEquals(9_000L, budget)
            handled.add(item.payload.eventId)
            true
        })
        assertEquals((0 until 30).map { "event-$it" }, handled)
        assertFalse(store.hasPending())
    }

    @Test
    fun failureKeepsItsAccountInOrderWhileOthersDrain() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        val first = store.record(event("offline", 1), true, 0)
        val second = store.record(event("offline", 2), true, 0)
        val other = store.record(event("online", 3), false, 0)
        val attempts = mutableListOf<DiracPendingPush>()
        assertFalse(DiracPushDrain.drain(store, { 10_000 }) { item, _ ->
            attempts.add(item)
            item != first
        })
        assertEquals(listOf(first, other), attempts)
        assertEquals(listOf(first.copy(failures = 1)), store.wave(4, emptySet()))
        store.acknowledge(first)
        assertEquals(listOf(second), store.wave(4, emptySet()))
    }

    @Test
    fun dropsAfterFiveFailedBatchesAcrossReopensAndContinuesAccount() = runBlocking {
        val path = folder.newFolder()
        val store = DiracPendingPushes(path)
        val first = store.record(event("account", 1), false, 0)
        val second = store.record(event("account", 2), false, 0)
        val discarded = mutableListOf<String>()
        val acknowledged = mutableListOf<String>()
        repeat(DiracPushDrain.MAX_FAILURES) { attempt ->
            val reopened = DiracPendingPushes(path)
            assertEquals(attempt, reopened.wave(4, emptySet()).single().failures)
            assertEquals(attempt == DiracPushDrain.MAX_FAILURES - 1,
                DiracPushDrain.drain(reopened, { 10_000 },
                    acknowledged = { acknowledged.add(it.key) },
                    discarded = { discarded.add(it.key) },
                ) { item, _ -> item.key == second.key })
        }
        assertEquals(listOf(first.key), discarded)
        assertEquals(listOf(second.key), acknowledged)
        assertFalse(store.hasPending())
    }

    @Test
    fun exhaustedBudgetKeepsEveryUnconfirmedRecordAndStopsHandovers() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        val first = store.record(event("account", 1), false, 0)
        store.record(event("account", 2), false, 0)
        val attempted = mutableListOf<DiracPendingPush>()
        assertFalse(DiracPushDrain.drain(store, { 1_250 }) { item, _ ->
            attempted.add(item)
            delay(10_000)
            true
        })
        assertEquals(listOf(first), attempted)
        assertEquals(listOf(first), store.wave(4, emptySet()))
    }
}
