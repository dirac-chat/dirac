package app.tauri.sharetarget

import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger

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
 * Threads for calls into the provider of the app that shares. Each call gets
 * a thread of its own, at most [max] at once: a call that never returns, even
 * when interrupted, keeps its own thread and holds up no other call.
 */
class Workers(private val max: Int, private val name: String) {
    private val busy = AtomicInteger(0)

    /** Starts [task] on a thread of its own; false when [max] are busy. */
    fun start(task: () -> Unit): Boolean {
        while (true) {
            val now = busy.get()
            if (now >= max) return false
            if (busy.compareAndSet(now, now + 1)) break
        }
        val thread = Thread({
            try {
                task()
            } finally {
                busy.decrementAndGet()
            }
        }, name)
        thread.isDaemon = true
        thread.start()
        return true
    }
}

/**
 * Calls into the provider of the app that shares, which may throw, or never
 * answer. Each call runs on a worker of its own ([Workers]), and all the
 * calls made for one share get [budgetMs] together: a call that fails or
 * runs past it answers null, and once the time is spent the rest are not
 * made. When every worker is held by a call that never returned, a call
 * answers null at once.
 */
class Lookups(private val budgetMs: Long, private val workers: Workers = Workers(8, "share-lookup")) {
    fun session(now: () -> Long = System::currentTimeMillis): Session = Session(now() + budgetMs, now)

    inner class Session internal constructor(private val until: Long, private val now: () -> Long) {
        fun <R> call(block: () -> R): R? {
            val left = until - now()
            if (left <= 0) return null
            val task = FutureTask(Callable(block))
            if (!workers.start { task.run() }) return null
            return try {
                task.get(left, TimeUnit.MILLISECONDS)
            } catch (e: TimeoutException) {
                task.cancel(true)
                null
            } catch (e: ExecutionException) {
                null
            } catch (e: InterruptedException) {
                task.cancel(true)
                Thread.currentThread().interrupt()
                null
            }
        }
    }
}
