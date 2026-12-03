package app.tauri.sharetarget

import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareIntakeTest {
    /** A provider call that never answers, interrupted or not. */
    private fun stubborn(release: CountDownLatch) {
        while (release.count > 0) {
            try {
                release.await()
            } catch (_: InterruptedException) {
            }
        }
    }

    @Test
    fun a_newer_share_forgets_the_streams_of_the_one_before() {
        val streams = ShareStreams<String>(maxBytes = 100)
        streams.replace(mapOf("a" to "first", "b" to "first too"))
        val early = streams.take("a")!!
        streams.replace(mapOf("c" to "second"))
        assertNull(streams.take("b"))
        // A copy that had already started is stopped before it writes.
        assertNull(streams.allowance(early))
        assertEquals("second", streams.take("c")!!.stream)
    }

    @Test
    fun a_text_share_also_replaces_the_one_before() {
        val streams = ShareStreams<String>(maxBytes = 100)
        streams.replace(mapOf("a" to "file"))
        streams.replace(emptyMap())
        assertNull(streams.take("a"))
    }

    @Test
    fun the_streams_of_one_share_share_one_limit() {
        val streams = ShareStreams<String>(maxBytes = 100)
        streams.replace(mapOf("a" to "1", "b" to "2", "c" to "3"))
        val a = streams.take("a")!!
        assertEquals(100L, streams.allowance(a))
        streams.spend(a, 70)
        val b = streams.take("b")!!
        assertEquals(30L, streams.allowance(b))
        streams.spend(b, 30)
        assertEquals(0L, streams.allowance(streams.take("c")!!))
        // A new share starts with the whole limit again.
        streams.replace(mapOf("d" to "4"))
        assertEquals(100L, streams.allowance(streams.take("d")!!))
    }

    @Test
    fun each_stream_is_copied_once() {
        val streams = ShareStreams<String>(maxBytes = 100)
        streams.replace(mapOf("a" to "1"))
        streams.take("a")!!
        assertNull(streams.take("a"))
    }

    @Test
    fun a_lookup_that_throws_answers_nothing() {
        val session = Lookups(budgetMs = 1_000).session()
        assertNull(session.call<String> { throw SecurityException("no") })
        assertEquals("fine", session.call { "fine" })
    }

    @Test(timeout = 10_000)
    fun a_lookup_that_never_answers_is_given_up_on_and_the_rest_are_not_made() {
        val hang = CountDownLatch(1)
        val session = Lookups(budgetMs = 300).session()
        val started = System.nanoTime()
        assertNull(session.call { stubborn(hang); "late" })
        val waited = (System.nanoTime() - started) / 1_000_000
        assertTrue("waited $waited ms", waited in 250..2_000)
        val made = AtomicInteger(0)
        assertNull(session.call { made.incrementAndGet() })
        assertEquals(0, made.get())
        hang.countDown()
    }

    @Test(timeout = 10_000)
    fun stalled_lookups_do_not_hold_up_the_next_share_beyond_its_own_budget() {
        val hang = CountDownLatch(1)
        val lookups = Lookups(budgetMs = 200, threads = 2)
        // Two shares from a provider that never answers take both threads.
        repeat(2) { lookups.session().call { stubborn(hang) } }
        val started = System.nanoTime()
        assertNull(lookups.session().call { "queued" })
        val waited = (System.nanoTime() - started) / 1_000_000
        assertTrue("waited $waited ms", waited < 2_000)
        hang.countDown()
    }
}
