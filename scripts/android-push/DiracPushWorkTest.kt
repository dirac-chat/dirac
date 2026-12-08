package chat.dirac

import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DiracPushWorkTest {
    @get:Rule val folder = TemporaryFolder()

    private fun event(tag: String, id: Int) = DiracPushPayload(tag, "!room:example.test", "event-$id", 1)
    private fun clear(tag: String) = DiracPushPayload(tag, null, null, 0)
    private fun DiracPendingPushes.add(payload: DiracPushPayload) = record(payload, false, 0).push
    private fun records(path: File) = path.listFiles().orEmpty().map { it.name }.sorted()

    @Test
    fun recordsSurviveReopenAndOnlyAcknowledgedFilesGoAway() {
        val path = folder.newFolder()
        val firstStore = DiracPendingPushes(path)
        val first = firstStore.record(event("account", 1), true, 14).push
        val second = firstStore.record(clear("account"), false, 15).push
        File(path, "${second.key}.tmp").writeText("incomplete")
        val reopened = DiracPendingPushes(path)
        assertEquals(listOf(first), reopened.ready(emptySet(), emptySet()))
        assertFalse("a half-written file is removed at load", File(path, "${second.key}.tmp").exists())
        reopened.acknowledge(first)
        assertEquals(listOf(second), reopened.ready(emptySet(), emptySet()))
        val third = reopened.add(event("account", 3))
        reopened.acknowledge(second)
        assertEquals(listOf(third), DiracPendingPushes(path).ready(emptySet(), emptySet()))
    }

    @Test
    fun anUnreadableRecordIsRemovedAndHoldsNoOtherAccount() = runBlocking {
        val path = folder.newFolder()
        val store = DiracPendingPushes(path)
        store.add(event("first", 1))
        val healthy = store.add(event("second", 2))
        // Cut short by a failing disk: it cannot be read back.
        val corrupt = File(path, records(path).first())
        corrupt.writeBytes(corrupt.readBytes().copyOf(5))
        val reopened = DiracPendingPushes(path)
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(reopened, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(listOf(healthy), handled)
        assertEquals(1, reopened.removedAtLoad)
        assertEquals(emptyList<String>(), records(path))
    }

    @Test
    fun aRecordThatCannotBeReadForNowIsKeptAndReadAgain() = runBlocking {
        val path = folder.newFolder()
        val store = DiracPendingPushes(path)
        val owed = store.add(event("first", 1))
        val healthy = store.add(event("second", 2))
        val file = File(path, owed.key)
        // A read error that is not the record's own (here: no permission).
        assertTrue(file.setReadable(false))
        val reopened = DiracPendingPushes(path)
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(reopened, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(listOf(healthy), handled)
        assertTrue("kept: it is still owed", file.exists())
        assertEquals(0, reopened.removedAtLoad)
        assertTrue(reopened.hasPending())
        assertTrue(file.setReadable(true))
        DiracPushDrain.drain(reopened, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(listOf(healthy, owed), handled)
        assertFalse(reopened.hasPending())
    }

    @Test
    fun drainsThirtyInOrderAndKeepsSingleAccountSequential() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        repeat(30) { store.record(event("account", it), true, it.toLong()) }
        val handled = mutableListOf<String?>()
        var withBackend = 0
        val drained = DiracPushDrain.drain(store, { 10_000 }) { item, budget ->
            assertEquals(9_000L, budget)
            assertEquals("one push of an account at a time", 0, withBackend++)
            delay(1)
            withBackend--
            handled.add(item.payload.eventId)
            true
        }
        assertEquals(DiracDrained(retired = 30, failed = 0, outOfTime = false), drained)
        assertEquals((0 until 30).map { "event-$it" }, handled)
        assertFalse(store.hasPending())
    }

    @Test
    fun aFailedEventHoldsNeitherTheNextEventNorAnotherAccount() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        val first = store.add(event("offline", 1))
        val second = store.add(event("offline", 2))
        val other = store.add(event("online", 3))
        val attempts = mutableListOf<DiracPendingPush>()
        val drained = DiracPushDrain.drain(store, { 10_000 }) { item, _ ->
            attempts.add(item)
            item != first
        }
        assertEquals(DiracDrained(retired = 2, failed = 1, outOfTime = false), drained)
        assertEquals(setOf(first, second, other), attempts.toSet())
        assertEquals("tried once in a run", 3, attempts.size)
        assertEquals(listOf(first), store.ready(emptySet(), emptySet()))
    }

    @Test
    fun aClearWaitsForEarlierRecordsAndLaterOnesWaitForIt() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        val before = store.add(event("account", 1))
        val read = store.add(clear("account"))
        val after = store.add(event("account", 2))
        val attempts = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> attempts.add(item); false }
        assertEquals("nothing passes a clear, nor a clear an earlier push", listOf(before), attempts)
        attempts.clear()
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> attempts.add(item); true }
        assertEquals(listOf(before, read, after), attempts)
    }

    @Test
    fun failuresNeverDiscardAnOwedAlertOrClear() = runBlocking {
        val path = folder.newFolder()
        val store = DiracPendingPushes(path)
        val alert = store.add(event("account", 1))
        val read = store.add(clear("account"))
        // Homeserver unreachable through many runs and process restarts.
        repeat(25) {
            val reopened = DiracPendingPushes(path)
            val drained = DiracPushDrain.drain(reopened, { 10_000 }) { _, _ -> false }
            assertEquals(DiracDrained(retired = 0, failed = 1, outOfTime = false), drained)
        }
        assertEquals(listOf(alert.key, read.key), records(path))
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(DiracPendingPushes(path), { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals("the homeserver is back: both are handled, in order", listOf(alert, read), handled)
        assertEquals(emptyList<String>(), records(path))
    }

    @Test
    fun aSlowAccountHoldsNoHealthyAccount() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        val slow = store.add(event("slow", 0))
        repeat(10) { store.add(event("healthy", it + 1)) }
        val release = CompletableDeferred<Unit>()
        var healthy = 0
        withTimeout(5_000) {
            DiracPushDrain.drain(store, { 30_000 }) { item, _ ->
                if (item == slow) {
                    release.await()
                } else if (++healthy == 10) {
                    // Every healthy push went while the slow one still waits.
                    release.complete(Unit)
                }
                true
            }
        }
        assertEquals(10, healthy)
        assertFalse(store.hasPending())
    }

    @Test
    fun aPushAlreadyQueuedAddsNoRecord() {
        val path = folder.newFolder()
        val store = DiracPendingPushes(path)
        val alert = store.record(event("account", 1), false, 0)
        assertTrue(alert.added)
        // The same event again, with a newer count: one record.
        val again = store.record(event("account", 1).copy(unread = 4), true, 1)
        assertEquals(DiracRecorded(alert.push, false), again)
        // Another account's push of the same event is its own.
        assertTrue(store.record(event("other", 1), false, 0).added)
        // A clear behind a clear that waits adds nothing; one behind a
        // clear the backend is handling already is kept.
        val read = store.record(clear("account"), false, 2)
        assertTrue(read.added)
        assertFalse(store.record(clear("account").copy(roomId = "!room:example.test"), false, 3).added)
        store.handing(read.push.key)
        assertTrue(store.record(clear("account"), false, 4).added)
        store.handed(read.push.key)
        assertEquals(4, records(path).size)
        assertEquals(4, DiracPendingPushes(path).size())
        // An event after a clear is a record of its own, also if seen before
        // the clear: its first record still comes first.
        assertFalse(store.record(event("account", 1), false, 5).added)
        assertTrue(store.record(event("account", 2), false, 5).added)
    }

    @Test
    fun aBurstOfOneEventStaysOneRecordWhileTheHomeserverIsDown() = runBlocking {
        val path = folder.newFolder()
        val store = DiracPendingPushes(path)
        repeat(500) {
            store.record(event("account", it % 3), true, it.toLong())
            store.record(clear("account"), false, it.toLong())
            DiracPushDrain.drain(store, { 10_000 }) { _, _ -> false }
        }
        assertEquals("three events, each with one clear behind it", 6, records(path).size)
    }

    @Test
    fun exhaustedBudgetKeepsEveryUnconfirmedRecordAndStopsHandovers() = runBlocking {
        val store = DiracPendingPushes(folder.newFolder())
        val first = store.add(event("account", 1))
        store.add(event("account", 2))
        val attempted = mutableListOf<DiracPendingPush>()
        val drained = DiracPushDrain.drain(store, { 1_250 }) { item, _ ->
            attempted.add(item)
            delay(10_000)
            true
        }
        assertEquals(DiracDrained(retired = 0, failed = 0, outOfTime = true), drained)
        assertEquals(listOf(first), attempted)
        assertEquals(listOf(first), store.ready(emptySet(), emptySet()))
    }
}
