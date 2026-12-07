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
import android.os.SystemClock
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import chat.dirac.backend.DiracBackend
import chat.dirac.backend.PushDone
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val WORK_NAME = "dirac-pending-pushes"
// WorkManager uses a separate foreground service on Android 11 and earlier.
private const val WORK_NOTIFICATION_ID = 0x445058
internal const val PUSH_WAKE_GENERATION = "generation"
private const val LOG_TAG = "DiracPush"

internal fun debugPushLog(context: Context, message: () -> String) {
    if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
        Log.i(LOG_TAG, message())
    }
}

internal object DiracPushWork {
    private var store: DiracPendingPushes? = null
    private var workRequested = false
    private var wakeGeneration = 0L
    private var requestedWake: Long? = null
    private var wakeService: Pair<DiracPushWakeService, Long>? = null
    private val pendingCallbacks = mutableMapOf<String, CompletableDeferred<Boolean>>()

    @Synchronized
    fun store(context: Context): DiracPendingPushes =
        store ?: DiracPendingPushes(File(context.noBackupFilesDir, "pending-pushes")).also { store = it }

    @Synchronized
    fun receive(context: Context, push: DiracPushPayload, highPriority: Boolean): Boolean {
        val receipt = SystemClock.elapsedRealtime()
        val item = try {
            store(context).record(push, highPriority, receipt)
        } catch (_: IOException) {
            Log.e(LOG_TAG, "Could not record an incoming push")
            return false
        }
        debugPushLog(context) { "recorded key=${item.key} high=$highPriority" }
        if (highPriority && !DiracPushNotification.available) {
            debugPushLog(context) { "wake unavailable: notifier missing" }
        } else if (highPriority && requestedWake == null) {
            val generation = ++wakeGeneration
            requestedWake = generation
            try {
                context.startForegroundService(
                    Intent(context, DiracPushWakeService::class.java).putExtra(PUSH_WAKE_GENERATION, generation)
                )
            } catch (_: IllegalStateException) {
                requestedWake = null
                debugPushLog(context) { "wake unavailable" }
            } catch (_: SecurityException) {
                requestedWake = null
                debugPushLog(context) { "wake unavailable" }
            }
        }
        schedule(context)
        return true
    }

    @Synchronized
    fun resume(context: Context) {
        if (store(context).hasPending()) schedule(context)
    }

    private fun schedule(context: Context) {
        if (workRequested) return
        workRequested = true
        val builder = OneTimeWorkRequest.Builder(DiracPushWorker::class.java)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
        // Android 10–11 runs expedited work with a foreground notification.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S || DiracPushNotification.available) {
            builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        }
        val request = builder.build()
        // When an old worker has observed an empty queue but has not yet
        // returned success, append the successor behind it instead of dropping
        // the new work with KEEP.
        val result = try {
            WorkManager.getInstance(context)
                .enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.APPEND_OR_REPLACE, request).result
        } catch (_: IllegalStateException) {
            workRequested = false
            Log.e(LOG_TAG, "Could not schedule pending pushes")
            return
        }
        result.addListener({
            try {
                result.get()
            } catch (_: Exception) {
                synchronized(this) { workRequested = false }
                Log.e(LOG_TAG, "Could not schedule pending pushes")
            }
        }, { it.run() })
    }

    @Synchronized
    fun workerStarted() {
        workRequested = true
    }

    @Synchronized
    fun finishIfEmpty(context: Context): Boolean {
        if (store(context).hasPending()) return false
        workRequested = false
        stopWake()
        return true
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

    @Synchronized
    fun workerRetrying() {
        // WorkManager will retry this job. An incoming push must not restart
        // its backoff or spend another attempt on the same queued head.
        stopWake()
    }

    private fun stopWake() {
        requestedWake = null
        wakeService?.first?.stopSelf()
    }

    suspend fun handover(context: Context, item: DiracPendingPush, budgetMs: Long): Boolean {
        val newCallback = CompletableDeferred<Boolean>()
        val callback = synchronized(this) {
            pendingCallbacks.getOrPut(item.key) { newCallback }
        }
        if (callback === newCallback) {
            debugPushLog(context) {
                "handover key=${item.key} latency_ms=${(SystemClock.elapsedRealtime() - item.receivedAt).coerceAtLeast(0)}"
            }
            try {
                with(item.payload) {
                    DiracBackend.push(
                        context, tag, roomId, eventId, unread ?: -1, item.highPriority,
                        done = PushDone { callback.complete(it) },
                        budgetMs = minOf(budgetMs, DiracBackend.PUSH_BUDGET_MS),
                    )
                }
            } catch (_: RuntimeException) {
                callback.complete(false)
                Log.e(LOG_TAG, "Could not hand pending push to the backend")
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
    override suspend fun getForegroundInfo(): ForegroundInfo =
        ForegroundInfo(WORK_NOTIFICATION_ID, checkNotNull(DiracPushNotification.create(applicationContext)).second)

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val context = applicationContext
        val store = DiracPushWork.store(context)
        val discarded = AtomicInteger()
        val deadline = SystemClock.elapsedRealtime() + DiracPushDrain.DRAIN_BUDGET_MS
        fun remaining(): Long =
            minOf(deadline, DiracPushWork.currentWakeDeadline() - 10_000) - SystemClock.elapsedRealtime()

        DiracPushWork.workerStarted()
        var finished = false
        try {
            while (remaining() > 0) {
                val drained = DiracPushDrain.drain(store, ::remaining,
                    acknowledged = { item ->
                        DiracPushWork.forgetAcknowledged(item.key)
                        debugPushLog(context) { "handled key=${item.key} result=true" }
                    },
                    discarded = { item ->
                        DiracPushWork.forgetAcknowledged(item.key)
                        discarded.incrementAndGet()
                    },
                ) { item, budgetMs ->
                    DiracPushWork.handover(context, item, budgetMs).also { handled ->
                        if (!handled) debugPushLog(context) { "handled key=${item.key} result=false" }
                    }
                }
                if (!drained) return@withContext Result.retry()
                if (DiracPushWork.finishIfEmpty(context)) {
                    finished = true
                    return@withContext Result.success()
                }
            }
            Result.retry()
        } catch (_: IOException) {
            Log.e(LOG_TAG, "Could not read or acknowledge pending pushes")
            Result.retry()
        } finally {
            if (!finished) DiracPushWork.workerRetrying()
            if (discarded.get() > 0) Log.w(LOG_TAG, "retry limit reached dropped_count=${discarded.get()}")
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
