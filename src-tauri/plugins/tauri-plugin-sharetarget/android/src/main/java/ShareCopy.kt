package app.tauri.sharetarget

import java.io.File
import java.io.IOException
import java.io.InputStream

/** Why a shared stream was not copied; its message is shown to the page. */
class CopyRefused(message: String) : IOException(message)

/**
 * What a copy of a shared stream may take. Any installed app can share to
 * Dirac without the user doing anything, and the copy starts at once, so
 * nothing it sends may fill the device's storage or keep a thread busy.
 */
class CopyLimits(
    /**
     * The most one share's streams are copied to, together: a long video
     * from the gallery. The page never holds a shared file: it shows it, and
     * the backend sends it, from the copy.
     */
    val maxBytes: Long = 1024L * 1024 * 1024,
    /**
     * The space a copy always leaves free on the cache's file system. Small,
     * so that a phone short of space still takes a picture: what the copies
     * may take at all is bounded by [maxBytes] and [keptBytes].
     */
    val keepFree: Long = 100L * 1024 * 1024,
    /**
     * What the copies kept from earlier shares may weigh together: at least
     * [maxBytes], so that the copies of one share never push each other out.
     */
    val keptBytes: Long = 1024L * 1024 * 1024,
    /** How long a copy is kept; the page drops a share older than this. */
    val maxAgeMs: Long = 30L * 60 * 1000,
    /** How long a copy may take, from the page's call on; the page waits a little longer. */
    val deadlineMs: Long = 30_000L,
)

object ShareCopy {
    /** What the user is told of a copy past its deadline. */
    const val TOO_SLOW = "the other app took too long to send the file"

    /** What the user is told of a copy a newer share ended. */
    const val REPLACED = "a newer share replaced it"

    /** A size as the user reads it: whole gigabytes, else megabytes. */
    fun sizeText(bytes: Long): String {
        val mb = 1024L * 1024
        return if (bytes % (1024 * mb) == 0L) "${bytes / (1024 * mb)} GB" else "${bytes / mb} MB"
    }

    private const val CHUNK = 64 * 1024
    /** How often, in bytes, the free space is looked at. */
    private const val SPACE_EVERY = 1024L * 1024

    /**
     * Removes the copies in [dir] made before [before], but those the file
     * [kept] names, one a line, which `restart` in `backend/host-tauri`
     * writes. It counts for one start, also when it cannot be read.
     */
    fun dropLeftovers(dir: File, kept: File, before: Long) {
        val waiting = try {
            kept.readLines().toSet()
        } catch (_: IOException) {
            emptySet()
        }
        kept.delete()
        dir.listFiles()?.filter { it.lastModified() < before && it.name !in waiting }?.forEach { it.delete() }
    }

    /**
     * Makes room before a copy: removes the files in [dir] older than
     * [CopyLimits.maxAgeMs], then the oldest copies until the rest weigh at
     * most [CopyLimits.keptBytes]. A partial file still being written by
     * another copy is left alone unless it is that old.
     */
    fun tidy(dir: File, now: Long, limits: CopyLimits) {
        val files = dir.listFiles()?.filter { it.isFile }.orEmpty()
        val (old, recent) = files.partition { now - it.lastModified() > limits.maxAgeMs }
            .let { (old, recent) -> old to recent.filterNot { it.name.endsWith(".part") } }
        old.forEach { it.delete() }
        var total = recent.sumOf { it.length() }
        for (file in recent.sortedBy { it.lastModified() }) {
            if (total <= limits.keptBytes) break
            total -= file.length()
            file.delete()
        }
    }

    /**
     * Copies [input] into [target], through a partial file beside it, and
     * answers with its size. Refuses, and leaves nothing behind, a stream
     * larger than [allowed] (what is left of its share's
     * [CopyLimits.maxBytes]), one that would leave less than
     * [CopyLimits.keepFree] free, at any moment of the copy, one still going
     * when [stopped] says so (its deadline passed) and one whose share
     * [replaced] says a newer one has replaced. A read that never returns is
     * ended by closing [input] from elsewhere.
     */
    fun copy(
        input: InputStream,
        target: File,
        limits: CopyLimits,
        stopped: () -> Boolean,
        usableSpace: () -> Long,
        allowed: Long = limits.maxBytes,
        replaced: () -> Boolean = { false },
    ): Long {
        val partial = File(target.parentFile, "${target.name}.part")
        try {
            var total = 0L
            var checkedAt = -SPACE_EVERY
            partial.outputStream().use { to ->
                val buffer = ByteArray(CHUNK)
                while (true) {
                    if (stopped()) throw CopyRefused(TOO_SLOW)
                    if (replaced()) throw CopyRefused(REPLACED)
                    val read = try {
                        input.read(buffer)
                    } catch (e: IOException) {
                        if (stopped()) throw CopyRefused(TOO_SLOW)
                        throw e
                    }
                    if (read < 0) break
                    total += read
                    if (total > allowed) {
                        val what = if (allowed < limits.maxBytes) "the files shared together are" else "it is"
                        throw CopyRefused("$what larger than ${sizeText(limits.maxBytes)}")
                    }
                    if (total - checkedAt >= SPACE_EVERY) {
                        checkedAt = total
                        // Up to this much is written before the next look.
                        if (usableSpace() - SPACE_EVERY < limits.keepFree) {
                            throw CopyRefused("there isn’t enough free space on this device")
                        }
                    }
                    to.write(buffer, 0, read)
                }
            }
            if (stopped()) throw CopyRefused(TOO_SLOW)
            if (!partial.renameTo(target)) throw IOException("Dirac couldn’t save a copy")
            return total
        } catch (e: Exception) {
            partial.delete()
            target.delete()
            throw e
        }
    }
}
