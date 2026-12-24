package chat.dirac

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.ListenableWorker.Result
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import chat.dirac.backend.DiracBackend
import chat.dirac.backend.PushDone
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val WORK_NAME = "dirac-pending-pushes"

// How long a push's work may take before the wake service takes over, whose
// notification Android shows. The message itself is nearly always on screen
// well before. Within the some 10 s in which Android lets an app a
// high-priority push woke start a foreground service.
internal const val WAKE_DELAY_MS = 7_000L

// Outlasts the delay by what starting the service can take.
private const val EARLY_WAKE_MS = WAKE_DELAY_MS + 6_000L
internal const val PUSH_WAKE_GENERATION = "generation"
private const val LOG_TAG = "DiracPush"

internal fun debugPushLog(context: Context, message: () -> String) {
    if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
        Log.i(LOG_TAG, message())
    }
}

internal object DiracPushWork {
    private var store: DiracPendingPushes? = null
    // A request WorkManager has not started yet, made by this process.
    private var requested = false
    // The worker run now in doWork, by the number workerStarted gave it.
    private var running: Long? = null
    private var runs = 0L
    // A push came while a run was under way: the next run starts at once.
    private var arrived = false
    private val main by lazy { Handler(Looper.getMainLooper()) }
    // The wake service's start, while it waits for the work to take long.
    private var wakeDue: Runnable? = null
    // Keeps the device awake until then.
    private var earlyWake: PowerManager.WakeLock? = null
    private var wakeGeneration = 0L
    private var requestedWake: Long? = null
    private var wakeService: Pair<DiracPushWakeService, Long>? = null
    private val pendingCallbacks = mutableMapOf<String, CompletableDeferred<Boolean>>()
    // Tags a homeserver pushed a count for that is not handled yet.
    private val counted = mutableSetOf<String>()

    @Synchronized
    fun store(context: Context): DiracPendingPushes =
        store ?: DiracPendingPushes(
            File(context.noBackupFilesDir, "pending-pushes.journal"),
            File(context.noBackupFilesDir, "pending-pushes"),
        ).also { store = it }

    /** `pushed`: it came from the homeserver, not from a look of this phone's own. */
    @Synchronized
    fun receive(context: Context, push: DiracPushPayload, highPriority: Boolean, pushed: Boolean = true): Boolean {
        val receipt = SystemClock.elapsedRealtime()
        Log.i(LOG_TAG, if (pushed) "push received high=$highPriority" else "looks for what was read")
        val recorded = try {
            store(context).record(push, highPriority, receipt)
        } catch (_: IOException) {
            Log.e(LOG_TAG, "Could not record an incoming push")
            handOverUnrecorded(context, push, highPriority)
            return false
        }
        val item = recorded.push
        if (recorded.added) {
            debugPushLog(context) { "recorded key=${item.key} high=$highPriority" }
        } else {
            debugPushLog(context) { "coalesced key=${item.key} high=$highPriority" }
        }
        if (highPriority && !DiracPushNotification.available) {
            debugPushLog(context) { "wake unavailable: notifier missing" }
        } else if (highPriority) {
            wakeFor(context.applicationContext)
        }
        schedule(context)
        if (pushed && item.lane.counts) counted.add(push.tag)
        return true
    }

    // Only now is it known whether the tag is an account's of this phone.
    @Synchronized
    private fun settled(context: Context, item: DiracPendingPush, known: Boolean) {
        val tag = item.payload.tag
        when (DiracReadLooks.after(item, known, item.lane.counts && counted.remove(tag))) {
            DiracReadLooks.Next.LOOK -> DiracReadLooks.told(context, tag)
            DiracReadLooks.Next.NEVER -> DiracReadLooks.countCame(context, tag)
            null -> {}
        }
    }

    /**
     * Firebase dropped the pushes it held while the phone was offline: what
     * is unread in every account is looked for instead.
     */
    @Synchronized
    fun dropped(context: Context) {
        Log.i(LOG_TAG, "pushes were dropped before they came")
        try {
            store(context).recordDropped(SystemClock.elapsedRealtime())
        } catch (_: IOException) {
            Log.e(LOG_TAG, "Could not record that pushes were dropped")
            return
        }
        schedule(context)
    }

    /**
     * Keeps the device awake for a high-priority push, and starts the wake
     * service only once its work has taken [WAKE_DELAY_MS]: the service must
     * show a notification of its own, which a message shown at once has no
     * need of, and a push that turns out to show nothing even less.
     */
    private fun wakeFor(context: Context) {
        if (wakeDue != null || requestedWake != null) return
        earlyWake = context.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "${context.packageName}:push-received").apply {
                setReferenceCounted(false)
                acquire(EARLY_WAKE_MS)
            }
        val due = object : Runnable {
            override fun run() = startWake(context, this)
        }
        wakeDue = due
        main.postDelayed(due, WAKE_DELAY_MS)
    }

    @Synchronized
    private fun startWake(context: Context, due: Runnable) {
        if (wakeDue !== due) return
        wakeDue = null
        val generation = ++wakeGeneration
        requestedWake = generation
        try {
            context.startForegroundService(
                Intent(context, DiracPushWakeService::class.java).putExtra(PUSH_WAKE_GENERATION, generation)
            )
        } catch (_: IllegalStateException) {
            // The worker goes on without it.
            requestedWake = null
            debugPushLog(context) { "wake unavailable" }
        } catch (_: SecurityException) {
            requestedWake = null
            debugPushLog(context) { "wake unavailable" }
        }
    }

    private fun endEarlyWake() {
        earlyWake?.let { if (it.isHeld) it.release() }
        earlyWake = null
    }

    // Best effort for a push the disk would not take: the backend may still
    // show it while this process lives.
    private fun handOverUnrecorded(context: Context, push: DiracPushPayload, highPriority: Boolean) {
        try {
            with(push) {
                DiracBackend.push(context, tag, roomId, eventId, unread ?: -1, highPriority)
            }
        } catch (_: RuntimeException) {
            Log.e(LOG_TAG, "Could not hand an unrecorded push to the backend")
        }
    }

    // At process start: records whose enqueue a stop cut off, and a run a
    // stopped process left in WorkManager's backoff, start now. A job the
    // process was started for, not yet running, is replaced by this one.
    @Synchronized
    fun resume(context: Context) {
        if (store(context).hasPending()) schedule(context)
    }

    /**
     * Makes a run start now: a run under way takes the push itself and is
     * followed by another at once ([finishRun]); otherwise a new request
     * replaces any that waits, also one WorkManager holds back after a failed
     * run, so that a push of a healthy account never waits out the backoff
     * another account's failures built up.
     */
    private fun schedule(context: Context) {
        if (running != null) {
            arrived = true
            return
        }
        if (requested) return
        enqueue(context, ExistingWorkPolicy.REPLACE)
    }

    private fun enqueue(context: Context, policy: ExistingWorkPolicy) {
        requested = true
        val builder = OneTimeWorkRequest.Builder(DiracPushWorker::class.java)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            // Owed pushes are never dropped, so the pause grows slowly: a
            // homeserver back after hours is tried again within minutes.
            .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
        // Android 10–11 runs expedited work in a foreground service, whose
        // notification would show for every push. There WorkManager starts
        // this work in the process the push woke.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        }
        val request = builder.build()
        val result = try {
            WorkManager.getInstance(context).enqueueUniqueWork(WORK_NAME, policy, request).result
        } catch (_: IllegalStateException) {
            requested = false
            Log.e(LOG_TAG, "Could not schedule pending pushes")
            return
        }
        result.addListener({
            try {
                result.get()
            } catch (_: Exception) {
                synchronized(this) { requested = false }
                Log.e(LOG_TAG, "Could not schedule pending pushes")
            }
        }, { it.run() })
    }

    /** A worker run begins; the number identifies it to [finishRun] and [runStopped]. */
    @Synchronized
    fun workerStarted(): Long {
        requested = false
        arrived = false
        return (++runs).also { running = it }
    }

    /**
     * How a run ends: done when nothing is queued; followed by another at
     * once when a push came meanwhile or time ran out on work that went
     * well; otherwise retried after WorkManager's backoff, which the next
     * push cuts short ([schedule]).
     */
    @Synchronized
    fun finishRun(context: Context, run: Long, drained: DiracDrained?): Result {
        if (running == run) running = null
        if (!store(context).hasPending()) {
            stopWake()
            return Result.success()
        }
        if (arrived || (drained != null && drained.outOfTime && drained.retired > 0)) {
            arrived = false
            // Chained behind this run, which ends with success now.
            enqueue(context, ExistingWorkPolicy.APPEND_OR_REPLACE)
            if (requested) return Result.success()
        }
        // WorkManager will retry this job. An incoming push starts a new
        // one at once instead.
        stopWake()
        return Result.retry()
    }

    /** A run stopped without an outcome (cancelled, or stopped by Android). */
    @Synchronized
    fun runStopped(run: Long) {
        if (running != run) return
        running = null
        stopWake()
    }

    @Synchronized
    fun currentWakeDeadline(): Long = wakeService?.first?.deadline ?: Long.MAX_VALUE

    @Synchronized
    fun registerWake(service: DiracPushWakeService, generation: Long): Boolean {
        if (requestedWake != generation) return false
        wakeService = service to generation
        return true
    }

    @Synchronized
    fun wakeStopped(service: DiracPushWakeService) {
        val active = wakeService ?: return
        if (active.first === service) {
            wakeService = null
            if (requestedWake == active.second) requestedWake = null
        }
    }

    private fun stopWake() {
        wakeDue?.let(main::removeCallbacks)
        wakeDue = null
        endEarlyWake()
        requestedWake = null
        wakeService?.first?.stopSelf()
    }

    /**
     * Every push so far is handled: nothing left of the run is worth keeping
     * the device awake for beyond what Android's work does, nor the wake
     * service's notification. A push that comes now is woken for as ever.
     */
    @Synchronized
    fun allHandled() = stopWake()

    /** See [DiracBriefSync]. */
    suspend fun syncBriefly(context: Context, tag: String, budgetMs: Long): Boolean {
        val callback = CompletableDeferred<Boolean>()
        val began = SystemClock.elapsedRealtime()
        DiracBackend.syncBriefly(context, tag, PushDone { done, _ -> callback.complete(done) }, budgetMs)
        return callback.await().also { done ->
            debugPushLog(context) { "brief sync done=$done took_ms=${SystemClock.elapsedRealtime() - began}" }
        }
    }

    suspend fun handover(context: Context, item: DiracPendingPush, budgetMs: Long): Boolean {
        val newCallback = CompletableDeferred<Boolean>()
        val store = store(context)
        val callback = synchronized(this) {
            pendingCallbacks.getOrPut(item.key) { newCallback }
        }
        if (callback === newCallback) {
            debugPushLog(context) {
                "handover key=${item.key} latency_ms=${(SystemClock.elapsedRealtime() - item.receivedAt).coerceAtLeast(0)}"
            }
            store.handing(item.key)
            callback.invokeOnCompletion { store.handed(item.key) }
            try {
                val done = PushDone { handled, known ->
                    callback.complete(handled)
                    if (handled) settled(context, item, known)
                }
                val budget = minOf(budgetMs, DiracBackend.PUSH_BUDGET_MS)
                if (item.payload.tag == DiracPendingPushes.EVERY_ACCOUNT) {
                    val tags = DiracBackend.pushTags(context, budget)
                    if (tags != null) store.split(item, tags)
                    callback.complete(tags != null)
                } else if (item.isCatchUp) {
                    val rooms = store.catchUpRooms(item)
                    if (rooms != null && rooms.isEmpty()) {
                        // The alerts kept fill every conversation: none of
                        // the collapsed ones could be shown.
                        callback.complete(true)
                    } else {
                        // One line per room, "count<TAB>room"; none for every room.
                        val named = rooms.orEmpty().entries.joinToString("\n") { "${it.value}\t${it.key}" }
                        DiracBackend.catchUp(context, item.payload.tag, named, done, budget)
                    }
                } else {
                    with(item.payload) {
                        DiracBackend.push(
                            context, tag, roomId, eventId, unread ?: -1, item.highPriority,
                            done = done, budgetMs = budget,
                        )
                    }
                }
            } catch (_: RuntimeException) {
                callback.complete(false)
                Log.e(LOG_TAG, "Could not hand pending push to the backend")
            } catch (_: IOException) {
                callback.complete(false)
                Log.e(LOG_TAG, "Could not record which accounts to catch up")
            }
        }
        // A stopped WorkManager job must not cancel the native callback. A
        // later job waits for that same call in this process.
        val handled = callback.await()
        if (!handled) synchronized(this) { pendingCallbacks.remove(item.key, callback) }
        return handled
    }

    @Synchronized
    fun forgetAcknowledged(key: String) {
        pendingCallbacks.remove(key)
    }
}

class DiracPushWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val context = applicationContext
        val store = DiracPushWork.store(context)
        val deadline = SystemClock.elapsedRealtime() + DiracPushDrain.DRAIN_BUDGET_MS
        fun remaining(): Long =
            minOf(deadline, DiracPushWork.currentWakeDeadline() - 10_000) - SystemClock.elapsedRealtime()

        val run = DiracPushWork.workerStarted()
        val syncs = DiracBriefSync({ tag, budgetMs -> DiracPushWork.syncBriefly(context, tag, budgetMs) },
            DiracBackend::endBriefSyncs)
        var finished = false
        try {
            if (store.removedAtLoad > 0) Log.w(LOG_TAG, "broken_queue_lines_removed=${store.removedAtLoad}")
            val skipped = mutableSetOf<String>()
            var retired = 0
            var failed = 0
            var outOfTime = false
            // Pushes that arrive during the drain join it; one more pass
            // takes any that came as it ended.
            while (remaining() > 0) {
                val drained = DiracPushDrain.drain(store, ::remaining, skipped,
                    acknowledged = { item ->
                        DiracPushWork.forgetAcknowledged(item.key)
                        syncs.handled(item)
                        debugPushLog(context) { "handled key=${item.key} result=true" }
                    },
                ) { item, budgetMs ->
                    DiracPushWork.handover(context, item, budgetMs).also { handled ->
                        if (!handled) debugPushLog(context) { "handled key=${item.key} result=false" }
                    }
                }
                retired += drained.retired
                failed += drained.failed
                outOfTime = drained.outOfTime
                if (outOfTime) break
                if (store.ready(emptySet(), skipped).isNotEmpty()) continue
                // Each push told what it had to: the accounts sync for the
                // app's next opening, until another push comes.
                if (syncs.hasNone) break
                DiracPushWork.allHandled()
                if (!syncs.run(store.arrivals, ::remaining)) break
            }
            if (failed > 0) debugPushLog(context) { "run failed_count=$failed queued=${store.size()}" }
            finished = true
            DiracPushWork.finishRun(context, run, DiracDrained(retired, failed, outOfTime))
        } catch (_: IOException) {
            Log.e(LOG_TAG, "Could not read or acknowledge pending pushes")
            finished = true
            DiracPushWork.finishRun(context, run, null)
        } finally {
            syncs.close()
            if (!finished) DiracPushWork.runStopped(run)
        }
    }
}

// Repair the gap between recording a push and committing the WorkManager
// enqueue if Android killed the process between the two operations.
class DiracPushRecovery : ContentProvider() {
    override fun onCreate(): Boolean {
        val app = context?.applicationContext ?: return false
        Handler(Looper.getMainLooper()).post { DiracPushWork.resume(app) }
        return true
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?,
        selectionArgs: Array<out String>?): Int = 0
}
