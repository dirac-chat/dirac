package chat.dirac

import java.io.DataOutputStream
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DiracPushWorkTest {
    @get:Rule val folder = TemporaryFolder()

    private fun event(tag: String, id: Int, room: String = "!room:example.test") =
        DiracPushPayload(tag, room, "event-$id", 1)
    private fun clear(tag: String) = DiracPushPayload(tag, null, null, 0)
    private fun count(tag: String, unread: Int = 2) = DiracPushPayload(tag, null, null, unread)
    private fun wake(tag: String) = DiracPushPayload(tag, null, null, null)
    private fun journal() = File(folder.newFolder(), "pending-pushes.journal")
    private fun DiracPendingPushes.add(payload: DiracPushPayload) = record(payload, false, 0).push
    // A new store on the same journal: what a process started after a stop reads.
    private fun reopened(journal: File) = DiracPendingPushes(journal)
    private fun keys(journal: File) = reopened(journal).all().map { it.key }

    @Test
    fun recordsSurviveReopenAndOnlyAcknowledgedOnesGoAway() {
        val journal = journal()
        val first = DiracPendingPushes(journal).record(event("account", 1), true, 14).push
        val second = reopened(journal).record(clear("account"), false, 15).push
        // A stop while a line was written: never confirmed, cut away.
        journal.appendText("A\t0000000000000000099-")
        val store = reopened(journal)
        // The clear waits for the push before it.
        assertEquals(listOf(first), store.ready(emptySet(), emptySet()))
        assertEquals(1, store.removedAtLoad)
        store.acknowledge(first)
        val third = reopened(journal).add(event("account", 3))
        val again = reopened(journal)
        assertEquals(listOf(third, second), again.ready(emptySet(), emptySet()))
        again.acknowledge(second)
        assertEquals(listOf(third), reopened(journal).ready(emptySet(), emptySet()))
    }

    @Test
    fun aPushToLookForARequestIsItsOwnKindAndHoldsNothing() {
        assertEquals(wake("account"), DiracPushPayload.fromFields("account", null, null, null, wake = true))
        assertEquals(null, DiracPushPayload.fromFields("account", null, null, null))
        assertEquals(null, DiracPushPayload.fromFields("account", "!room", "event", null, wake = true))
        assertEquals(null, DiracPushPayload.fromFields("account", null, null, 0, wake = true))
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val looks = store.record(wake("account"), true, 1)
        assertTrue(looks.added)
        assertTrue(looks.push.isWake)
        assertFalse("it closes nothing", looks.push.isClear)
        assertFalse("one that waits looks for both", store.record(wake("account"), true, 2).added)
        store.handing(looks.push.key)
        assertTrue(store.record(wake("account"), true, 3).added)
        val alert = store.add(event("account", 1))
        // Alerts do not wait for it, and it is read back as it was.
        assertEquals(listOf(alert), store.ready(emptySet(), store.all().filter { it.isWake }.map { it.key }.toSet()))
        assertEquals(2, reopened(journal).all().count { it.isWake })
    }

    @Test
    fun aGarbledLineIsDroppedAndHoldsNoOtherAccount() = runBlocking {
        val journal = journal()
        DiracPendingPushes(journal).add(event("first", 1))
        val healthy = reopened(journal).add(event("second", 2))
        // A failing disk garbles the first record.
        journal.writeText(journal.readText().replaceFirst("\tfirst\t", "\tfirst"))
        val store = reopened(journal)
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(listOf(healthy), handled)
        assertEquals(1, store.removedAtLoad)
        assertEquals(emptyList<String>(), keys(journal))
    }

    @Test
    fun aJournalThatCannotBeReadForNowIsKeptAndReadAgain() = runBlocking {
        val journal = journal()
        val owed = DiracPendingPushes(journal).add(event("first", 1))
        // A read error that is not the journal's own (here: no permission).
        assertTrue(journal.setReadable(false))
        val store = reopened(journal)
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(emptyList<DiracPendingPush>(), handled)
        assertTrue("still owed", store.hasPending())
        assertTrue(journal.setReadable(true))
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(listOf(owed), handled)
        assertFalse(store.hasPending())
    }

    @Test
    fun drainsThirtyInOrderAndKeepsSingleAccountSequential() = runBlocking {
        val store = DiracPendingPushes(journal())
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
        val store = DiracPendingPushes(journal())
        val first = store.add(event("offline", 1))
        val second = store.add(event("offline", 2))
        val other = store.add(event("online", 3))
        val attempts = mutableListOf<DiracPendingPush>()
        val drained = DiracPushDrain.drain(store, { 10_000 }) { item, _ ->
            attempts.add(item)
            item != first
        }
        assertEquals(DiracDrained(retired = 2, failed = 1, outOfTime = false), drained)
        assertEquals("once more before the next of its room", listOf(first, first, second),
            attempts.filter { it != other })
        assertEquals("the others once", 4, attempts.size)
        assertEquals(listOf(first), store.ready(emptySet(), emptySet()))
    }

    @Test
    fun aChangedCountWaitsOnceAndHoldsUpNoAlert() = runBlocking {
        assertEquals(count("account"), DiracPushPayload.fromFields("account", null, null, 2))
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val changed = store.record(count("account"), false, 1).push
        assertTrue(changed.isCount)
        assertFalse("it does not say everything was read", changed.isClear)
        assertFalse("one that waits looks for both", store.record(count("account", 1), false, 2).added)
        assertTrue("another account's is its own", store.record(count("other"), false, 2).added)
        val alert = store.add(event("account", 1))
        val read = store.add(clear("account"))
        val after = store.add(event("account", 2))
        // It survives a stop, and goes after everything else was tried. The
        // clear goes after what came before it, and fails.
        val later = reopened(journal)
        assertEquals(5, later.size())
        val attempts = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(later, { 10_000 }) { item, _ ->
            if (item.payload.tag == "account") attempts.add(item)
            item != read
        }
        assertEquals(listOf(alert, after), attempts.filter { it.isEvent })
        assertEquals(listOf(read, changed), attempts.filter { !it.isEvent })
        assertTrue(attempts.indexOf(read) > attempts.indexOf(alert))
        assertTrue(attempts.indexOf(changed) > attempts.indexOf(after))
        assertEquals(listOf(read.key), keys(journal))
        // With the backend already, it may have looked before this one.
        val asked = DiracPendingPushes(journal())
        val now = asked.record(count("account"), false, 3)
        assertTrue(now.added)
        asked.handing(now.push.key)
        assertTrue(asked.record(count("account"), false, 4).added)
        // A clear that waits last looks at everything.
        val clears = DiracPendingPushes(journal())
        clears.add(clear("account"))
        assertFalse(clears.record(count("account"), false, 5).added)
    }

    @Test
    fun aFailedPushHoldsAClearForOneTryAndNothingWaitsForTheClear() = runBlocking {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val before = store.add(event("account", 1))
        val read = store.add(clear("account"))
        val after = store.add(event("account", 2))
        val attempts = mutableListOf<DiracPendingPush>()
        // The earlier push fails: the clear goes after its one try.
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> attempts.add(item); item == read }
        assertEquals(setOf(before, read, after), attempts.toSet())
        assertEquals("the first of a room twice, the others once", 4, attempts.size)
        assertTrue(attempts.indexOf(read) > attempts.lastIndexOf(before))
        assertEquals(listOf(before.key, after.key), keys(journal))
        attempts.clear()
        // A clear that fails holds nothing that came after it.
        val later = reopened(journal)
        val read2 = later.add(clear("account"))
        val after2 = later.add(event("account", 3))
        DiracPushDrain.drain(later, { 10_000 }) { item, _ -> attempts.add(item); false }
        assertEquals(listOf(before, before, after, after, after2), attempts.filter { it.isEvent })
        assertEquals(listOf(read2), attempts.filter { !it.isEvent })
        assertEquals(listOf(before.key, after.key, read2.key, after2.key), keys(journal))
    }

    // The message behind a "nothing unread" push the homeserver does not
    // answer, and behind one that a count changed.
    @Test
    fun aCountThatHangsHoldsUpNoMessageAlsoNotOneThatArrivesMeanwhile() = runBlocking {
        for (hanging in listOf(clear("account"), count("account"))) {
            val store = DiracPendingPushes(journal())
            val stuck = store.add(hanging)
            // The other places are no help: as many counts of other accounts
            // hang as may be with the backend at a time.
            repeat(3) { store.add(clear("other-$it")) }
            val waiting = if (hanging.unread == 0) store.add(event("account", 1)) else null
            val started = CompletableDeferred<Unit>()
            val told = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            val done = mutableListOf<DiracPendingPush>()
            withTimeout(5_000) {
                launch {
                    started.await()
                    // Nothing returns from the backend now: only its arrival
                    // says that there is something to hand over.
                    delay(50)
                    store.add(event("account", 2))
                    store.add(event("new", 3))
                    told.await()
                    assertFalse("the count had not come back", stuck in done)
                    release.complete(Unit)
                }
                DiracPushDrain.drain(store, { 30_000 }) { item, _ ->
                    if (item.lane.counts) {
                        started.complete(Unit)
                        release.await()
                    }
                    done.add(item)
                    if (done.count { it.isEvent } == (if (waiting == null) 2 else 3)) told.complete(Unit)
                    true
                }
            }
            assertTrue("the count is done too", stuck in done)
            assertFalse(store.hasPending())
        }
    }

    @Test
    fun aClearGoesOnlyOnceEveryEarlierMessageWasTried() = runBlocking {
        val store = DiracPendingPushes(journal())
        val earlier = (1..3).map { store.add(event("account", it)) }
        val read = store.add(clear("account"))
        val release = CompletableDeferred<Unit>()
        val order = mutableListOf<DiracPendingPush>()
        withTimeout(5_000) {
            launch { delay(50); assertFalse(read in order); release.complete(Unit) }
            DiracPushDrain.drain(store, { 30_000 }) { item, _ ->
                if (item == earlier.last()) release.await()
                order.add(item)
                true
            }
        }
        assertEquals(earlier + read, order)
    }

    @Test
    fun failuresNeverDiscardAnOwedAlertOrClear() = runBlocking {
        val journal = journal()
        val alert = DiracPendingPushes(journal).add(event("account", 1))
        val read = reopened(journal).add(clear("account"))
        // Homeserver unreachable through many runs and process restarts.
        repeat(25) {
            val drained = DiracPushDrain.drain(reopened(journal), { 10_000 }) { _, _ -> false }
            assertEquals(DiracDrained(retired = 0, failed = 2, outOfTime = false), drained)
        }
        assertEquals(listOf(alert.key, read.key), keys(journal))
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(reopened(journal), { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals("the homeserver is back: both are handled, in order", listOf(alert, read), handled)
        assertEquals(emptyList<String>(), keys(journal))
    }

    // On a clock of its own: a push that hangs takes 40 s, the others none.
    private suspend fun run(store: DiracPendingPushes, hangs: (DiracPendingPush) -> Boolean): List<DiracPendingPush> {
        var left = DiracPushDrain.DRAIN_BUDGET_MS
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(store, { left }) { item, _ ->
            val hung = hangs(item)
            if (hung) left -= 40_000 else handled.add(item)
            !hung
        }
        return handled
    }

    @Test
    fun aRoomWhosePushesHangLeavesTheRunToTheAccountsOtherRooms() = runBlocking {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val stuck = (0 until 6).map { store.add(event("account", it, "!stuck:example.test")) }
        val others = (10 until 13).map { store.add(event("account", it, "!other:example.test")) }
        val hangs = { item: DiracPendingPush -> item.payload.roomId == "!stuck:example.test" }
        assertEquals("in order, in the first run", others, run(store, hangs))
        assertEquals("the rest is owed still", stuck.map { it.key }, keys(journal))
        // The next runs: what is new in another room goes first.
        val new = store.add(event("account", 20, "!other:example.test"))
        assertEquals(listOf(new), run(store, hangs))
        assertEquals(stuck.map { it.key }, keys(journal))
        assertEquals("once it no longer hangs, all of it, in order", stuck, run(store) { false })
        assertFalse(store.hasPending())
    }

    @Test
    fun theMessagesOfARoomAreToldInTheirOrderAlsoWhenOneFailsAtFirst() = runBlocking {
        val once = { failing: DiracPendingPush ->
            var left = 1
            { item: DiracPendingPush -> item == failing && left-- > 0 }
        }
        // The later ones wait already, or come before the next run.
        val waiting = DiracPendingPushes(journal())
        val three = (1..3).map { waiting.add(event("account", it)) }
        assertEquals(three, run(waiting, once(three.first())))
        val alone = DiracPendingPushes(journal())
        val first = alone.add(event("account", 1))
        assertEquals(emptyList<DiracPendingPush>(), run(alone, once(first)))
        val later = (2..3).map { alone.add(event("account", it)) }
        assertEquals(listOf(first) + later, run(alone) { false })
        // The oldest of many, collapsed into one entry, stay before the rest.
        val many = DiracPendingPushes(journal())
        repeat(DiracPendingPushes.ACCOUNT_ALERTS + 5) { many.add(event("account", it)) }
        val all = many.all()
        assertTrue(all.first().isCatchUp)
        assertEquals(all, run(many, once(all.first())))
    }

    @Test
    fun aMessageThatCannotBeToldLetsTheNewerOnesOfItsRoomGo() = runBlocking {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val never = store.add(event("account", 1))
        val newer = (2..3).map { store.add(event("account", it)) }
        assertEquals(newer, run(store) { it == never })
        // Later runs try it first, and once.
        val newest = store.add(event("account", 4))
        val attempts = mutableListOf<DiracPendingPush>()
        assertEquals(listOf(newest), run(store) { attempts.add(it); it == never })
        assertEquals(listOf(never, newest), attempts)
        assertEquals(listOf(never.key), keys(journal))
    }

    @Test
    fun manyRoomsWhosePushesHangHoldBackOneRunAtMost() = runBlocking {
        val store = DiracPendingPushes(journal())
        repeat(4) { store.add(event("account", it, "!stuck-$it:example.test")) }
        val others = (10 until 13).map { store.add(event("account", it, "!other:example.test")) }
        val hangs = { item: DiracPendingPush -> item.payload.roomId!!.startsWith("!stuck") }
        val shown = run(store, hangs) + run(store, hangs)
        assertEquals(others, shown)
        assertEquals(4, store.size())
    }

    @Test
    fun accountsWhosePushesHangTakeNoPlaceFromAnother() = runBlocking {
        val store = DiracPendingPushes(journal())
        // As many as are with the backend at a time, each with more to come.
        repeat(3) { round -> repeat(4) { store.add(event("stuck-$it", round)) } }
        val healthy = store.add(event("healthy", 1))
        assertEquals(listOf(healthy), run(store) { it.payload.tag != "healthy" }.ifEmpty {
            run(store) { it.payload.tag != "healthy" }
        })
        assertEquals(12, store.size())
    }

    @Test
    fun aSlowAccountHoldsNoHealthyAccount() = runBlocking {
        val store = DiracPendingPushes(journal())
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
        val journal = journal()
        val store = DiracPendingPushes(journal)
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
        assertEquals(4, keys(journal).size)
        assertFalse(store.record(event("account", 1), false, 5).added)
        assertTrue(store.record(event("account", 2), false, 5).added)
    }

    @Test
    fun anAccountKeepsAtMostFiftyAlertsAndCollapsesItsOldestIntoACatchUp() = runBlocking {
        val journal = journal()
        val limit = DiracPendingPushes.ACCOUNT_ALERTS
        // An older alert in a quiet room, then a busy room, and another
        // account; every push after a process stop.
        reopened(journal).add(event("account", 0, "!quiet:example.test"))
        repeat(limit + 10) { reopened(journal).add(event("account", it + 1, "!busy:example.test")) }
        val others = (1..3).map { reopened(journal).add(event("other", it)) }
        val store = reopened(journal)
        val mine = store.all().filter { it.payload.tag == "account" }
        assertEquals(limit, mine.count { it.isEvent })
        val marker = mine.single { it.isCatchUp }
        assertEquals(mapOf("!quiet:example.test" to 1, "!busy:example.test" to 10), marker.catchUp)
        // It stands where the newest alert it took was: before the rest.
        assertEquals(marker, mine.first())
        assertEquals((11..limit + 10).map { "event-$it" }, mine.drop(1).map { it.payload.eventId })
        assertEquals("no account's growth touches another's", others, store.all().filter { it.payload.tag == "other" })
        // What it asks of the backend: the quiet room's alert; the busy
        // room's 50 kept alerts fill its conversation, so nothing more there.
        assertEquals(mapOf("!quiet:example.test" to 1), store.catchUpRooms(marker))
        // Handed over like any alert; once it is done, the account goes on.
        val handled = mutableListOf<DiracPendingPush>()
        DiracPushDrain.drain(store, { 10_000 }) { item, _ -> handled.add(item); true }
        assertEquals(marker, handled.first { it.payload.tag == "account" })
        assertEquals(emptyList<String>(), keys(journal))
    }

    @Test
    fun aRoomCountStopsAtWhatAConversationShowsAndManyRoomsMeanEveryRoom() {
        val journal = journal()
        repeat(DiracPendingPushes.ACCOUNT_ALERTS + 40) { reopened(journal).add(event("account", it)) }
        val one = reopened(journal).all().single { it.isCatchUp }
        assertEquals(mapOf("!room:example.test" to DiracPendingPushes.ROOM_CATCH_UP), one.catchUp)
        val wide = journal()
        repeat(DiracPendingPushes.ACCOUNT_ALERTS + DiracPendingPushes.CATCH_UP_ROOMS + 1) {
            reopened(wide).add(event("account", it, "!room-$it:example.test"))
        }
        val every = reopened(wide).all().single { it.isCatchUp }
        assertEquals(mapOf(DiracPendingPushes.EVERY_ROOM to DiracPendingPushes.ROOM_CATCH_UP), every.catchUp)
        assertEquals("every room", null, reopened(wide).catchUpRooms(every))
        // A room with few alerts kept asks for those and the collapsed ones.
        val few = journal()
        reopened(few).add(event("account", 0, "!few:example.test"))
        repeat(DiracPendingPushes.ACCOUNT_ALERTS) { reopened(few).add(event("account", it + 1, "!busy:example.test")) }
        reopened(few).add(event("account", 99, "!few:example.test"))
        val store = reopened(few)
        val marker = store.all().single { it.isCatchUp }
        assertEquals(mapOf("!few:example.test" to 1, "!busy:example.test" to 1), marker.catchUp)
        assertEquals(mapOf("!few:example.test" to 2), store.catchUpRooms(marker))
    }

    // Firebase keeps a hundred pushes for a phone that is offline; past that
    // it drops them all and says only that it did.
    @Test
    fun pushesFirebaseDroppedAreOwedAsOneCatchUpOfEveryAccount() = runBlocking {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val alert = store.add(event("account", 1))
        val dropped = store.recordDropped(7)
        assertTrue(dropped.added)
        assertTrue(dropped.push.isCatchUp)
        assertEquals("every room", null, store.catchUpRooms(dropped.push))
        assertFalse("one that waits covers the next", store.recordDropped(8).added)
        // It survives a stop, and holds up no account's push.
        val again = reopened(journal)
        assertEquals(setOf(alert, dropped.push), again.ready(emptySet(), emptySet()).toSet())
        // With the backend already, it may have looked before more were dropped.
        again.handing(dropped.push.key)
        assertTrue(again.recordDropped(9).added)
        again.handed(dropped.push.key)
        // Failed (still offline), it stays owed; done, it goes.
        DiracPushDrain.drain(again, { 10_000 }) { item, _ -> item == alert }
        assertEquals(2, reopened(journal).size())
        DiracPushDrain.drain(again, { 10_000 }) { _, _ -> true }
        assertEquals(emptyList<String>(), keys(journal))
        // The account syncs that follow a message's push name one account.
        val syncs = DiracBriefSync({ _, _ -> true }, {})
        syncs.handled(dropped.push)
        assertTrue(syncs.hasNone)
        // Nor are looks for what was read planned for it.
        assertEquals(null, DiracReadLooks.after(dropped.push, known = true, counted = false))
        // The tag it goes by is no account's.
        assertEquals(null, DiracPushPayload.fromFields(dropped.push.payload.tag, "!room", "event", 1))
    }

    // As the worker hands them over: the entry for every account asks for
    // their names alone.
    private suspend fun caughtUp(store: DiracPendingPushes, tags: List<String>?, down: Set<String>): List<String> {
        val asked = mutableListOf<String>()
        DiracPushDrain.drain(store, { 10_000 }) { item, _ ->
            if (item.payload.tag == DiracPendingPushes.EVERY_ACCOUNT) {
                if (tags != null) store.split(item, tags)
                tags != null
            } else {
                if (item.isCatchUp) asked.add(item.payload.tag)
                item.payload.tag !in down
            }
        }
        return asked
    }

    @Test
    fun droppedPushesAreCaughtUpForEachAccountByItself() = runBlocking {
        val journal = journal()
        DiracPendingPushes(journal).recordDropped(7)
        // The backend cannot say which accounts there are: owed still.
        assertEquals(emptyList<String>(), caughtUp(reopened(journal), null, emptySet()))
        assertEquals(listOf(DiracPendingPushes.EVERY_ACCOUNT), reopened(journal).all().map { it.payload.tag })
        // The one whose homeserver is down is tried again, and no other.
        val accounts = listOf("first", "down", "third")
        assertEquals(accounts, caughtUp(reopened(journal), accounts, setOf("down")).sortedBy(accounts::indexOf))
        repeat(3) { assertEquals(listOf("down"), caughtUp(reopened(journal), accounts, setOf("down"))) }
        val left = reopened(journal).all().single()
        assertEquals("every room", null, reopened(journal).catchUpRooms(left))
        assertTrue("an account's own: its looks and its sync follow", left.tellsOfAccount)
        assertEquals(listOf("down"), caughtUp(reopened(journal), accounts, emptySet()))
        assertEquals(emptyList<String>(), keys(journal))
    }

    @Test
    fun anAccountsCatchUpComesBeforeWhatCameAfterTheDrop() {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val before = store.add(event("account", 1))
        val dropped = store.recordDropped(7).push
        val after = store.add(event("account", 2))
        store.split(dropped, listOf("account"))
        for (now in listOf(store, reopened(journal))) {
            val all = now.all()
            assertEquals(listOf(before, after), all.filter { it.isEvent })
            assertTrue(all[1].isCatchUp)
            assertEquals(3, all.size)
        }
    }

    @Test
    fun aCatchUpThatWaitsAlreadyIsNotOwedTwice() {
        // One that names rooms becomes one of every room, with its place.
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val dropped = store.recordDropped(7).push
        repeat(DiracPendingPushes.ACCOUNT_ALERTS + 1) { store.add(event("account", it)) }
        val named = store.all().single { it.isCatchUp && it != dropped }
        store.split(dropped, listOf("account", "account"))
        val every = reopened(journal).all().single { it.isCatchUp }
        assertEquals(null, store.catchUpRooms(every))
        assertEquals(named.key.substringBefore('-'), every.key.substringBefore('-'))
        // One of every room that waits stays; one with the backend may have
        // looked before the pushes came.
        store.split(store.recordDropped(8).push, listOf("account"))
        assertEquals(listOf(every), store.all().filter { it.isCatchUp })
        store.handing(every.key)
        store.split(store.recordDropped(9).push, listOf("account"))
        assertEquals(2, store.all().count { it.isCatchUp })
    }

    @Test
    fun clearsAreNeverCollapsedAway() {
        val journal = journal()
        val limit = DiracPendingPushes.ACCOUNT_ALERTS
        // Every alert read elsewhere at once, while nothing can be handled.
        repeat(limit + 10) {
            reopened(journal).add(event("account", it))
            reopened(journal).add(clear("account"))
        }
        val all = reopened(journal).all()
        assertEquals(limit, all.count { it.isEvent })
        val marker = all.indexOfFirst { it.isCatchUp }
        assertTrue("a clear before the marker still closes what came before", all[marker - 1].isClear)
        assertTrue("the clear after the newest alert it took stays", all[marker + 1].isClear)
        assertTrue("every clear after an alert kept stays", all.last().isClear)
        assertFalse("clears left side by side are one",
            all.zipWithNext().any { (a, b) -> a.isClear && b.isClear })
        assertEquals(limit + 2, all.count { it.isClear })
    }

    @Test
    fun theJournalStaysSmallWhatRecordsComeAndGo() {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        val kept = store.add(event("account", 0))
        repeat(2_000) { store.acknowledge(store.add(event("account", it + 1))) }
        assertTrue("${journal.length()} bytes", journal.length() < 64 * 1024)
        assertEquals(listOf(kept.key), keys(journal))
    }

    @Test
    fun theJournalStaysSmallWhileNothingCanBeHandedOver() = runBlocking {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        // Pushes keep coming, each one new, and none is ever handled.
        repeat(2_000) {
            store.add(event("account", it))
            if (it % 7 == 0) store.add(clear("account"))
            if (it % 100 == 0) DiracPushDrain.drain(store, { 10_000 }) { _, _ -> false }
        }
        assertTrue("${journal.length()} bytes", journal.length() < 64 * 1024)
        val live = reopened(journal).all()
        assertEquals(DiracPendingPushes.ACCOUNT_ALERTS, live.count { it.isEvent })
        assertEquals(1, live.count { it.isCatchUp })
    }

    @Test
    fun recordsOfTheEarlierQueueAreMovedIntoTheJournal() {
        val legacy = folder.newFolder("pending-pushes")
        File(legacy, "0000000000000000001-00000000-0000-0000-0000-000000000001").outputStream().use { stream ->
            val data = DataOutputStream(stream)
            data.writeUTF("account")
            data.writeUTF("!room:example.test")
            data.writeUTF("event-1")
            data.writeInt(1)
            data.writeBoolean(true)
            data.writeLong(7)
            data.writeInt(0)
        }
        val journal = File(folder.root, "pending-pushes.journal")
        val moved = DiracPendingPushes(journal, legacy).all().single()
        assertEquals(event("account", 1), moved.payload)
        assertFalse(legacy.exists())
        assertNotNull(reopened(journal).all().single { it.payload == moved.payload })
    }

    @Test
    fun aRecordOfTheEarlierQueueThatCannotBeReadForNowIsKeptAndMovedLater() {
        val legacy = folder.newFolder("pending-pushes")
        val file = File(legacy, "0000000000000000001-00000000-0000-0000-0000-000000000001")
        file.outputStream().use { stream ->
            val data = DataOutputStream(stream)
            data.writeUTF("account")
            data.writeUTF("!room:example.test")
            data.writeUTF("event-1")
            data.writeInt(1)
            data.writeBoolean(false)
            data.writeLong(7)
            data.writeInt(0)
        }
        // A read error that is not the record's own (here: no permission).
        assertTrue(file.setReadable(false))
        val journal = File(folder.root, "pending-pushes.journal")
        val store = DiracPendingPushes(journal, legacy)
        assertEquals(emptyList<DiracPendingPush>(), store.all())
        assertTrue("kept: it is still owed", file.exists())
        assertTrue(store.hasPending())
        assertTrue(file.setReadable(true))
        assertEquals(event("account", 1), store.all().single().payload)
        assertFalse(legacy.exists())
        // Moved once, also when a later process looks again.
        assertEquals(1, DiracPendingPushes(journal, legacy).all().size)
    }

    @Test
    fun aBurstOfOneEventStaysOneRecordWhileTheHomeserverIsDown() = runBlocking {
        val journal = journal()
        val store = DiracPendingPushes(journal)
        repeat(500) {
            store.record(event("account", it % 3), true, it.toLong())
            store.record(clear("account"), false, it.toLong())
            DiracPushDrain.drain(store, { 10_000 }) { _, _ -> false }
        }
        assertEquals("three events, each with one clear behind it", 6, keys(journal).size)
    }

    @Test
    fun exhaustedBudgetKeepsEveryUnconfirmedRecordAndStopsHandovers() = runBlocking {
        val store = DiracPendingPushes(journal())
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

    @Test
    fun thePhoneLooksForReadsLessAndLessOftenAndForADayAtMost() {
        val pauses = generateSequence(0) { it + 1 }.map(DiracReadLooks::pauseMinutes).takeWhile { it != null }
            .filterNotNull().toList()
        assertEquals(1L, pauses.first())
        assertEquals("never more often than before", pauses.sorted(), pauses)
        assertEquals(60L, pauses.last())
        assertTrue("about a day", pauses.sum() in 23 * 60L..25 * 60L)
        assertEquals(null, DiracReadLooks.pauseMinutes(pauses.size + 5))
    }

    @Test
    fun onlyAnAccountOfThisPhoneIsLookedAfter() {
        val store = DiracPendingPushes(journal())
        val message = store.add(event("account", 1))
        val counts = listOf(count("account"), clear("account")).map { store.add(it) }
        assertEquals(DiracReadLooks.Next.LOOK, DiracReadLooks.after(message, known = true, counted = false))
        for (push in counts) {
            assertEquals(DiracReadLooks.Next.NEVER, DiracReadLooks.after(push, known = true, counted = true))
            // The phone's own look, which no homeserver pushed.
            assertEquals(null, DiracReadLooks.after(push, known = true, counted = false))
        }
        assertEquals(null, DiracReadLooks.after(store.add(wake("account")), known = true, counted = false))
        // A tag no account here has, however many come.
        repeat(600) {
            for (push in listOf(event("nobody-$it", 1), count("nobody-$it"), clear("nobody-$it"))) {
                assertEquals(null, DiracReadLooks.after(store.add(push), known = false, counted = true))
            }
        }
    }

    @Test
    fun aSyncIsOwedForMessagesOnlyAndOnceForAnAccount() = runBlocking {
        val store = DiracPendingPushes(journal())
        val synced = mutableListOf<String>()
        var ended = 0
        val syncs = DiracBriefSync({ tag, budget ->
            assertEquals(10_000L, budget)
            synced.add(tag)
            true
        }, { ended++ })
        for (push in listOf(count("counts"), clear("clears"), wake("wakes"))) syncs.handled(store.add(push))
        assertTrue(syncs.hasNone)
        syncs.close()
        assertEquals("nothing was asked", 0, ended)
        for (push in listOf(event("first", 1), event("second", 2), event("first", 3))) syncs.handled(store.add(push))
        while (store.arrivals.tryReceive().isSuccess) Unit
        assertFalse(syncs.run(store.arrivals) { 60_000 })
        assertEquals(listOf("first", "second"), synced)
        assertTrue(syncs.hasNone)
    }

    @Test
    fun aPushThatArrivesDuringASyncIsHandedOverFirstAndTheSyncOwedStill() = runBlocking {
        val store = DiracPendingPushes(journal())
        val asked = CompletableDeferred<Unit>()
        val tries = mutableListOf<String>()
        var ended = 0
        val syncs = DiracBriefSync({ tag, _ ->
            tries.add(tag)
            if (tries.size == 1) {
                asked.complete(Unit)
                delay(60_000)
            }
            true
        }, { ended++ })
        syncs.handled(store.add(event("account", 1)))
        while (store.arrivals.tryReceive().isSuccess) Unit
        launch {
            asked.await()
            store.add(event("other", 2))
        }
        withTimeout(5_000) { assertTrue(syncs.run(store.arrivals) { 60_000 }) }
        assertFalse(syncs.hasNone)
        withTimeout(5_000) { assertFalse(syncs.run(store.arrivals) { 60_000 }) }
        assertEquals(listOf("account", "account"), tries)
        syncs.close()
        syncs.close()
        assertEquals(1, ended)
    }

    @Test
    fun aSyncCutShortByAPushIsOwedAndNoneBeginsWithoutTime() = runBlocking {
        val store = DiracPendingPushes(journal())
        val budgets = mutableListOf<Long>()
        val syncs = DiracBriefSync({ _, budget -> budgets.add(budget); false }, {})
        syncs.handled(store.add(event("account", 1)))
        while (store.arrivals.tryReceive().isSuccess) Unit
        assertTrue(syncs.run(store.arrivals) { 5_000 })
        assertFalse(syncs.hasNone)
        assertFalse(syncs.run(store.arrivals) { 900 })
        assertEquals(listOf(4_000L), budgets)
    }
}
