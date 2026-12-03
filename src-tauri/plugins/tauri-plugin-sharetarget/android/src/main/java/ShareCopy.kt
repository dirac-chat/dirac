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
     * The most one share's streams are copied to, together. The page holds
     * every file of a share in memory until a room is chosen.
     */
    val maxBytes: Long = 256L * 1024 * 1024,
    /**
     * The space a copy always leaves free on the cache's file system. Small,
     * so that a phone short of space still takes a picture: what the copies
     * may take at all is bounded by [maxBytes] and [keptBytes].
     */
    val keepFree: Long = 100L * 1024 * 1024,
    /** What the copies kept from earlier shares may weigh together. */
    val keptBytes: Long = 256L * 1024 * 1024,
    /** How long a copy is kept; the page drops a share older than this. */
    val maxAgeMs: Long = 30L * 60 * 1000,
    /** How long a copy may take, from the page's call on; the page waits a little longer. */
    val deadlineMs: Long = 30_000L,
)

object ShareCopy {
    private const val CHUNK = 64 * 1024
    /** How often, in bytes, the free space is looked at. */
    private const val SPACE_EVERY = 1024L * 1024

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
     * [CopyLimits.keepFree] free, and one still going when [stopped] says so.
     * A read that never returns is ended by closing [input] from elsewhere.
     */
    fun copy(
        input: InputStream,
        target: File,
        limits: CopyLimits,
        stopped: () -> Boolean,
        usableSpace: () -> Long,
        allowed: Long = limits.maxBytes,
    ): Long {
        val partial = File(target.parentFile, "${target.name}.part")
        try {
            var total = 0L
            var checkedAt = -SPACE_EVERY
            partial.outputStream().use { to ->
                val buffer = ByteArray(CHUNK)
                while (true) {
                    if (stopped()) throw CopyRefused("the shared file took too long to read")
                    val read = try {
                        input.read(buffer)
                    } catch (e: IOException) {
                        if (stopped()) throw CopyRefused("the shared file took too long to read")
                        throw e
                    }
                    if (read < 0) break
                    total += read
                    if (total > allowed) {
                        val what = if (allowed < limits.maxBytes) "the shared files together are" else "the shared file is"
                        throw CopyRefused("$what larger than ${limits.maxBytes / (1024 * 1024)} MB")
                    }
                    if (total - checkedAt >= SPACE_EVERY) {
                        checkedAt = total
                        if (usableSpace() - read < limits.keepFree) {
                            throw CopyRefused("the device has too little free space for the shared file")
                        }
                    }
                    to.write(buffer, 0, read)
                }
            }
            if (stopped()) throw CopyRefused("the shared file took too long to read")
            if (!partial.renameTo(target)) throw IOException("could not keep the copy")
            return total
        } catch (e: Exception) {
            partial.delete()
            target.delete()
            throw e
        }
    }
}
