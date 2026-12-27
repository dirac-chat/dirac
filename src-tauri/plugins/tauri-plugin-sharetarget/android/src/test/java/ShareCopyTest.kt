package app.tauri.sharetarget

import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ShareCopyTest {
    private val plenty = { Long.MAX_VALUE }
    private val never = { false }

    private fun dir(): File = Files.createTempDirectory("shares").toFile()

    /** A stream that never ends, as a hostile provider may serve. */
    private class Endless : InputStream() {
        override fun read(): Int = 0
        override fun read(b: ByteArray, off: Int, len: Int): Int = len
    }

    private fun refused(block: () -> Unit): String {
        try {
            block()
        } catch (e: CopyRefused) {
            return e.message ?: ""
        }
        fail("the copy was not refused")
        return ""
    }

    private fun nothingLeft(dir: File) = assertEquals(emptyList<String>(), dir.list()!!.toList())

    @Test
    fun a_stream_is_copied_whole() {
        val dir = dir()
        val bytes = ByteArray(300_000) { it.toByte() }
        val size = ShareCopy.copy(ByteArrayInputStream(bytes), File(dir, "a"), CopyLimits(), never, plenty)
        assertEquals(bytes.size.toLong(), size)
        assertTrue(File(dir, "a").readBytes().contentEquals(bytes))
        assertEquals(listOf("a"), dir.list()!!.toList())
    }

    @Test
    fun an_endless_stream_stops_at_the_ceiling_and_leaves_nothing() {
        val dir = dir()
        val message = refused {
            ShareCopy.copy(Endless(), File(dir, "a"), CopyLimits(maxBytes = 1_000_000), never, plenty)
        }
        assertTrue(message, message.contains("larger than"))
        nothingLeft(dir)
    }

    @Test
    fun a_copy_leaves_the_free_space_it_must() {
        val dir = dir()
        val limits = CopyLimits(keepFree = 1000)
        val message = refused {
            ShareCopy.copy(ByteArrayInputStream(ByteArray(10_000)), File(dir, "a"), limits, never, usableSpace = { 5000L })
        }
        assertTrue(message, message.contains("free space"))
        nothingLeft(dir)
    }

    @Test
    fun a_copy_past_its_deadline_stops_and_leaves_nothing() {
        val dir = dir()
        // The deadline passes after a few reads.
        var asked = 0
        val message = refused {
            ShareCopy.copy(Endless(), File(dir, "a"), CopyLimits(maxBytes = Long.MAX_VALUE), {
                ++asked > 5
            }, plenty)
        }
        assertTrue(message, message.contains("too long"))
        nothingLeft(dir)
    }

    /**
     * A provider's stream that sends a little and then never again, until it
     * is closed from another thread: then the waiting read fails, as reads
     * from a provider's pipe do on Android. (Java's own piped streams keep
     * waiting through a close.)
     */
    private class Stalled : InputStream() {
        private val closed = CountDownLatch(1)
        private var sent = false

        override fun read(): Int = throw UnsupportedOperationException()

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (!sent) {
                sent = true
                return minOf(len, 1000)
            }
            closed.await()
            throw IOException("the stream was closed")
        }

        override fun close() = closed.countDown()
    }

    @Test(timeout = 10_000)
    fun a_read_that_hangs_ends_when_the_stream_is_closed() {
        val dir = dir()
        val reader = Stalled()
        val stopped = AtomicBoolean(false)
        val watchdog = Executors.newSingleThreadScheduledExecutor()
        watchdog.schedule({
            stopped.set(true)
            reader.close()
        }, 200, TimeUnit.MILLISECONDS)
        val message = refused {
            ShareCopy.copy(reader, File(dir, "a"), CopyLimits(), { stopped.get() }, plenty)
        }
        watchdog.shutdown()
        assertTrue(message, message.contains("too long"))
        nothingLeft(dir)
    }

    @Test
    fun old_and_excess_copies_go_oldest_first() {
        val dir = dir()
        val now = 10_000_000L
        val limits = CopyLimits(keptBytes = 250, maxAgeMs = 1000)
        fun file(name: String, size: Int, age: Long) = File(dir, name).apply {
            writeBytes(ByteArray(size))
            setLastModified(now - age)
        }
        file("stale", 10, 5000)
        file("oldest", 100, 900)
        file("older", 100, 500)
        file("newest", 100, 100)
        ShareCopy.tidy(dir, now, limits)
        assertFalse(File(dir, "stale").exists())
        assertFalse(File(dir, "oldest").exists())
        assertEquals(setOf("older", "newest"), dir.list()!!.toSet())
    }

    @Test
    fun a_stream_stops_at_what_its_share_has_left() {
        val dir = dir()
        val bytes = ByteArray(300_000)
        val message = refused {
            ShareCopy.copy(ByteArrayInputStream(bytes), File(dir, "a"), CopyLimits(maxBytes = 1_000_000), never, plenty, allowed = 200_000)
        }
        assertTrue(message, message.contains("together are larger than"))
        nothingLeft(dir)
    }

    @Test
    fun a_phone_short_of_space_still_takes_a_picture() {
        val dir = dir()
        val picture = ByteArray(2_000_000)
        val freeSpace = { 900L * 1024 * 1024 }
        val size = ShareCopy.copy(ByteArrayInputStream(picture), File(dir, "a"), CopyLimits(), never, freeSpace)
        assertEquals(picture.size.toLong(), size)
    }

    @Test
    fun a_start_removes_the_copies_before_it_but_those_a_restart_named() {
        val dir = dir()
        val kept = File(dir.parentFile, "${dir.name}-kept")
        val start = 10_000_000L
        for ((name, age) in listOf("film" to 5000, "sent" to 5000, "sent.part" to 5000, "new" to -5000)) {
            File(dir, name).apply { writeText(name); setLastModified(start - age) }
        }
        kept.writeText("film\ngone")
        ShareCopy.dropLeftovers(dir, kept, start)
        assertEquals(setOf("film", "new"), dir.list()!!.toSet())
        assertFalse(kept.exists())
        // The next start keeps only what is named again.
        ShareCopy.dropLeftovers(dir, kept, start)
        assertEquals(setOf("new"), dir.list()!!.toSet())
        // A list that cannot be read names nothing, and is gone too.
        kept.mkdir()
        ShareCopy.dropLeftovers(dir, kept, start)
        assertFalse(kept.exists())
    }

    @Test
    fun a_copy_still_being_written_is_left_alone() {
        val dir = dir()
        val now = 10_000_000L
        val limits = CopyLimits(keptBytes = 50, maxAgeMs = 1000)
        File(dir, "writing.part").apply { writeBytes(ByteArray(100)); setLastModified(now - 10) }
        File(dir, "stale.part").apply { writeBytes(ByteArray(100)); setLastModified(now - 5000) }
        ShareCopy.tidy(dir, now, limits)
        assertEquals(setOf("writing.part"), dir.list()!!.toSet())
    }

    @Test
    fun a_long_video_fits_where_it_did_not_before() {
        // A gallery video of several hundred megabytes: the page holds none
        // of it, so one share may take up to a gigabyte, and the copies kept
        // never push out those of the share being copied.
        val limits = CopyLimits()
        assertTrue(limits.maxBytes >= 1024L * 1024 * 1024)
        assertTrue(limits.keptBytes >= limits.maxBytes)
        assertEquals("1 GB", ShareCopy.sizeText(limits.maxBytes))
        assertEquals("256 MB", ShareCopy.sizeText(256L * 1024 * 1024))
    }

    @Test
    fun a_refusal_says_why_in_words_for_the_user() {
        val dir = dir()
        val tooLarge = refused {
            ShareCopy.copy(Endless(), File(dir, "a"), CopyLimits(maxBytes = 1024L * 1024), never, plenty)
        }
        assertEquals("it is larger than 1 MB", tooLarge)
        val tooSlow = refused {
            ShareCopy.copy(Endless(), File(dir, "b"), CopyLimits(), { true }, plenty)
        }
        assertEquals(ShareCopy.TOO_SLOW, tooSlow)
    }

    @Test
    fun the_free_space_floor_holds_between_two_looks() {
        // Half a megabyte above the floor: a copy of almost a megabyte would
        // go below it before the space is looked at again.
        val dir = dir()
        val limits = CopyLimits(keepFree = 100L * 1024 * 1024)
        val message = refused {
            ShareCopy.copy(ByteArrayInputStream(ByteArray(900_000)), File(dir, "a"), limits, never, { limits.keepFree + 512 * 1024 })
        }
        assertTrue(message, message.contains("free space"))
        nothingLeft(dir)
    }

    @Test
    fun a_copy_ends_when_a_newer_share_replaces_its_own() {
        val dir = dir()
        var reads = 0
        val message = refused {
            ShareCopy.copy(Endless(), File(dir, "a"), CopyLimits(maxBytes = Long.MAX_VALUE), never, plenty) { ++reads > 3 }
        }
        assertEquals(ShareCopy.REPLACED, message)
        nothingLeft(dir)
    }
}
