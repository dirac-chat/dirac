package chat.dirac

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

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
 * The looks are alarms that neither wake the phone nor ask for an exact time:
 * one due while it sleeps comes when it wakes. Delayed work of WorkManager
 * would not do, as Android may keep an idle app's jobs back for half an hour
 * to run them with others.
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

    enum class Next { LOOK, NEVER }

    /**
     * What a handled push means for its account's looks: a message's begins
     * them, a count that came from the homeserver (`counted`) makes them
     * needless. Nothing for a tag no account here has (`known`).
     */
    fun after(push: DiracPendingPush, known: Boolean, counted: Boolean): Next? = when {
        !known -> null
        push.isEvent || push.isCatchUp -> Next.LOOK
        push.lane.counts && counted -> Next.NEVER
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
        context.getSystemService(AlarmManager::class.java).cancel(alarm(context, tag, 0))
    }

    /** A message's push was handled: the looks for its account begin anew. */
    fun told(context: Context, tag: String) = plan(context, tag, 0)

    /** Look number `step` is due. */
    fun look(context: Context, tag: String, step: Int) {
        if (counted(context, tag) || !roomShown(context)) return
        // Like a homeserver's push of a count that is not zero: the backend
        // takes down what was read, and asks nothing where nothing is shown.
        DiracPushWork.receive(context, DiracPushPayload(tag, null, null, 1), highPriority = false, pushed = false)
        plan(context, tag, step + 1)
    }

    private fun roomShown(context: Context): Boolean =
        context.getSystemService(NotificationManager::class.java).activeNotifications
            .any { it.tag?.startsWith(ROOM_TAG) == true }

    // One alarm for each account: the data tells them apart, the step does not.
    private fun alarm(context: Context, tag: String, step: Int): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            0,
            Intent(context, DiracReadLookReceiver::class.java)
                .setData(Uri.fromParts("dirac-read-look", tag, null))
                .putExtra(DiracReadLookReceiver.STEP, step),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    /** Takes the place of the look planned for the account before. */
    private fun plan(context: Context, tag: String, step: Int) {
        val pause = pauseMinutes(step) ?: return
        if (counted(context, tag)) return
        try {
            context.getSystemService(AlarmManager::class.java).set(
                AlarmManager.ELAPSED_REALTIME,
                SystemClock.elapsedRealtime() + TimeUnit.MINUTES.toMillis(pause),
                alarm(context, tag, step),
            )
        } catch (_: IllegalStateException) {
            // Android holds as many alarms of the app as it takes: this look
            // is left out, and no push is held up for it.
            Log.w("DiracPush", "no further look for what was read")
        }
    }
}

class DiracReadLookReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val tag = intent.data?.schemeSpecificPart ?: return
        val step = intent.getIntExtra(STEP, 0)
        val app = context.applicationContext
        val pending = goAsync()
        thread(name = "dirac-read-look") {
            try {
                DiracReadLooks.look(app, tag, step)
            } finally {
                pending.finish()
            }
        }
    }

    internal companion object {
        const val STEP = "step"
    }
}
