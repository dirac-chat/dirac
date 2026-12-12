package chat.dirac

import android.app.NotificationManager
import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Looks by itself whether a message shown while Dirac is closed was read on
 * another device.
 *
 * Most homeservers push the new count when the account reads something, and
 * the backend then takes the notification down. Some (Continuwuity) push
 * nothing: there the phone would learn of the read only with the next
 * message. So once a push showed something, the phone asks again after a
 * while, less and less often, for as long as a room's notification is up. An
 * account whose homeserver was seen to push a count needs none of this.
 *
 * Android holds the looks back while the phone lies unused (Doze) and runs
 * those due when it is picked up.
 */
internal object DiracReadLooks {
    private const val PREFERENCES = "dirac-read-looks"
    private const val COUNTED = "counted"
    private const val ROOM_TAG = "room|"
    private val FIRST_MINUTES = longArrayOf(1, 2, 5, 10, 15, 30)
    // Once an hour after those, for about a day in all.
    private const val LOOKS = 29

    /** The pause before look number `step`; null once there is none. */
    fun pauseMinutes(step: Int): Long? = when {
        step < FIRST_MINUTES.size -> FIRST_MINUTES[step]
        step < LOOKS -> 60
        else -> null
    }

    private fun preferences(context: Context) =
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    private fun counted(context: Context, tag: String): Boolean =
        tag in preferences(context).getStringSet(COUNTED, emptySet()).orEmpty()

    /** A count came from the account's homeserver: it says by itself what was read. */
    @Synchronized
    fun countCame(context: Context, tag: String) {
        if (counted(context, tag)) return
        val known = preferences(context).getStringSet(COUNTED, emptySet()).orEmpty()
        preferences(context).edit().putStringSet(COUNTED, known + tag).apply()
        try {
            WorkManager.getInstance(context).cancelUniqueWork(name(tag))
        } catch (_: IllegalStateException) {
            // The next look finds the count and is the last.
        }
    }

    /** A message's push was handled: the looks for its account begin anew. */
    fun told(context: Context, tag: String) = plan(context, tag, 0, ExistingWorkPolicy.REPLACE)

    /** Look number `step` is due. */
    fun look(context: Context, tag: String, step: Int) {
        if (counted(context, tag) || !roomShown(context)) return
        // Like a homeserver's push of a count that is not zero: the backend
        // takes down what was read, and asks nothing where nothing is shown.
        DiracPushWork.receive(context, DiracPushPayload(tag, null, null, 1), highPriority = false, pushed = false)
        plan(context, tag, step + 1, ExistingWorkPolicy.APPEND_OR_REPLACE)
    }

    private fun roomShown(context: Context): Boolean =
        context.getSystemService(NotificationManager::class.java).activeNotifications
            .any { it.tag?.startsWith(ROOM_TAG) == true }

    private fun name(tag: String) = "dirac-read-look $tag"

    private fun plan(context: Context, tag: String, step: Int, policy: ExistingWorkPolicy) {
        val pause = pauseMinutes(step) ?: return
        if (counted(context, tag)) return
        val request = OneTimeWorkRequest.Builder(DiracReadLookWorker::class.java)
            .setInitialDelay(pause, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setInputData(
                Data.Builder().putString(DiracReadLookWorker.TAG, tag).putInt(DiracReadLookWorker.STEP, step).build()
            )
            .build()
        try {
            WorkManager.getInstance(context).enqueueUniqueWork(name(tag), policy, request)
        } catch (_: IllegalStateException) {
            Log.e("DiracPush", "Could not plan a look at what was read")
        }
    }
}

class DiracReadLookWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val tag = inputData.getString(TAG) ?: return Result.success()
        DiracReadLooks.look(applicationContext, tag, inputData.getInt(STEP, 0))
        return Result.success()
    }

    internal companion object {
        const val TAG = "tag"
        const val STEP = "step"
    }
}
