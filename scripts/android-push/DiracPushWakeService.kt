package chat.dirac

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock

// The notifier plugin can be absent while the native notification lanes land.
internal object DiracPushNotification {
    private val factory = try {
        val notifier = Class.forName("chat.dirac.notifications.DiracNotifications")
        val id = notifier.getField("ID_SERVICE").getInt(null)
        id to notifier.getMethod("serviceNotification", Context::class.java)
    } catch (_: ReflectiveOperationException) {
        null
    }

    val available: Boolean get() = factory != null

    fun create(context: Context): Pair<Int, Notification>? = factory?.let { (id, method) ->
        id to (method.invoke(null, context) as Notification)
    }
}

class DiracPushWakeService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var startedAt = 0L
    private val stop = Runnable { stopSelf() }
    internal var deadline = Long.MAX_VALUE
        private set

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val generation = intent?.getLongExtra(PUSH_WAKE_GENERATION, -1) ?: -1
        if (startedAt == 0L) {
            val (id, notification) = checkNotNull(DiracPushNotification.create(this))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE)
            } else {
                startForeground(id, notification)
            }
            startedAt = SystemClock.elapsedRealtime()
            deadline = startedAt + DiracPushDrain.WAKE_BUDGET_MS
            handler.postDelayed(stop, DiracPushDrain.WAKE_BUDGET_MS)
            debugPushLog(this) { "wake_started" }
        }

        // Even when the worker finished before onStartCommand, promote the
        // service first to satisfy startForegroundService's deadline.
        if (!DiracPushWork.registerWake(this, generation)) {
            stopSelf(startId)
        } else if (wakeLock == null) {
            val power = getSystemService(PowerManager::class.java)
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:push").apply {
                setReferenceCounted(false)
                acquire((deadline - SystemClock.elapsedRealtime()).coerceAtLeast(1))
            }
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int) {
        stopSelf(startId)
    }

    override fun onDestroy() {
        handler.removeCallbacks(stop)
        wakeLock?.let { if (it.isHeld) it.release() }
        stopForeground(STOP_FOREGROUND_REMOVE)
        DiracPushWork.wakeStopped(this)
        if (startedAt != 0L) debugPushLog(this) { "wake_stopped lifetime_ms=${SystemClock.elapsedRealtime() - startedAt}" }
        super.onDestroy()
    }
}
