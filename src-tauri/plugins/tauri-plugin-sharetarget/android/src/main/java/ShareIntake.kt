package app.tauri.sharetarget

import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * The streams of the newest share, by the IDs the page knows them by. A share
 * is a gesture made now: a newer one replaces the one before, whose streams
 * are no longer copied. All the streams of one share are copied within one
 * size limit together, because the page holds every file of a share in
 * memory until a room is chosen.
 */
class ShareStreams<T>(private val maxBytes: Long) {
    /** A stream taken for copying, with the share it came in. */
    class Claim<T>(val stream: T, internal val share: Long)

    private var share = 0L
    private val streams = HashMap<String, T>()
    private var spent = 0L

    /** Makes [items] the streams of the newest share, forgetting all others. */
    @Synchronized
    fun replace(items: Map<String, T>) {
        share += 1
        streams.clear()
        streams.putAll(items)
        spent = 0
    }

    /** Takes a stream for copying; each is copied once. */
    @Synchronized
    fun take(id: String): Claim<T>? = streams.remove(id)?.let { Claim(it, share) }

    /**
     * How many bytes the copy of [claim] may take, or null when a newer
     * share has replaced the one it came in.
     */
    @Synchronized
    fun allowance(claim: Claim<T>): Long? = if (claim.share == share) maxBytes - spent else null

    /** Counts a finished copy against its share's limit. */
    @Synchronized
    fun spend(claim: Claim<T>, bytes: Long) {
        if (claim.share == share) spent += bytes
    }
}

/**
 * Calls into the provider of the app that shares, which may throw, or never
 * answer. Each call runs on a lookup thread, and all the calls made for one
 * share get [budgetMs] together: a call that fails or runs past it answers
 * null, and once the time is spent the rest are not made.
 */
class Lookups(private val budgetMs: Long, threads: Int = 2) {
    private val pool = Executors.newFixedThreadPool(threads) { task ->
        Thread(task, "share-lookup").apply { isDaemon = true }
    }

    fun session(now: () -> Long = System::currentTimeMillis): Session = Session(now() + budgetMs, now)

    inner class Session internal constructor(private val until: Long, private val now: () -> Long) {
        fun <R> call(block: () -> R): R? {
            val left = until - now()
            if (left <= 0) return null
            val future = pool.submit(Callable(block))
            return try {
                future.get(left, TimeUnit.MILLISECONDS)
            } catch (e: TimeoutException) {
                future.cancel(true)
                null
            } catch (e: ExecutionException) {
                null
            } catch (e: InterruptedException) {
                future.cancel(true)
                Thread.currentThread().interrupt()
                null
            }
        }
    }
}
