package chat.dirac.owncalls

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import io.livekit.android.room.track.RemoteVideoTrack
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// The call of the test screen (`OwnCallActivity`). The foreground service
// keeps the microphone and the process while the screen is off; the calls of
// the app itself have the one of tauri-plugin-call.
internal class OwnCallService : Service() {
  private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
  private val devices = CallDevices(microphone = true, camera = true) { call?.apply() }
  private var wake: PowerManager.WakeLock? = null
  var call: OwnCall? = null
    private set

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == HANG_UP) {
      call?.hangUp()
      return START_NOT_STICKY
    }
    val account = intent?.getStringExtra("account")
    val room = intent?.getStringExtra("room")
    if (account == null || room == null || call != null) return START_NOT_STICKY
    running = this
    startForeground(
      NOTIFICATION, notification(),
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
    )
    wake = getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dirac:own-call").apply { acquire() }
    val signals = if (intent.getBooleanExtra("signals", false)) TestSignals() else null
    signals?.let { scope.launch { while (true) { delay(REPORT_MS); say(it.report()) } } }
    say("start")
    if (signals != null) scope.launch {
      val refuses = withContext(Dispatchers.IO) { CallMedia.refusesPrivate() }
      say("elsewhere $refuses")
    }
    call = OwnCall(applicationContext, devices, signals, true, hears).also {
      it.start(account, room, """{"video":true}""")
    }
    return START_NOT_STICKY
  }

  private val hears = object : OwnCall.Hears {
    override fun changed() {}
    override fun say(what: String) = this@OwnCallService.say(what)
    override fun picture(id: String) = show(id)
    override fun ended(why: String, code: String) {
      screen?.finish()
      stopSelf()
    }
  }

  private fun show(id: String) {
    if (id != OwnCall.OWN) screen?.show(CallMedia.Picture.of(id), call?.track(id) as? RemoteVideoTrack)
  }

  fun attach() {
    call?.shownNames?.forEach(::show)
  }

  // What is asked of the call from outside its own screen.
  fun ask(what: String) {
    when (what) {
      "hold" -> devices.hold()
      "resume" -> devices.resume()
      "mute" -> devices.choose(CallDevices.Device.MICROPHONE, false)
      "unmute" -> devices.choose(CallDevices.Device.MICROPHONE, true)
      "camera on" -> devices.choose(CallDevices.Device.CAMERA, true)
      "camera off" -> devices.choose(CallDevices.Device.CAMERA, false)
      "sound on" -> devices.chooseSound(true)
      "sound off" -> devices.chooseSound(false)
      "flip" -> call?.flip()
    }
    say("asked $what")
  }

  override fun onDestroy() {
    call?.close()
    wake?.release()
    scope.cancel()
    if (running === this) running = null
    super.onDestroy()
  }

  private fun say(what: String) {
    Log.i(TAG, what)
    if (!what.startsWith("{")) screen?.say(what)
  }

  private fun notification(): Notification {
    getSystemService(NotificationManager::class.java)
      .createNotificationChannel(NotificationChannel(CHANNEL, "Call (test)", NotificationManager.IMPORTANCE_LOW))
    val back = PendingIntent.getActivity(
      this, 0, Intent(this, OwnCallActivity::class.java), PendingIntent.FLAG_IMMUTABLE
    )
    val end = PendingIntent.getService(
      this, 1, Intent(this, OwnCallService::class.java).setAction(HANG_UP), PendingIntent.FLAG_IMMUTABLE
    )
    return Notification.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_sys_phone_call)
      .setContentTitle("Call (test)")
      .setContentIntent(back)
      .addAction(Notification.Action.Builder(null, "Hang up", end).build())
      .setOngoing(true)
      .build()
  }

  companion object {
    const val TAG = "OwnCallTest"
    private const val HANG_UP = "chat.dirac.owncalls.HANG_UP"
    private const val CHANNEL = "own-call-test"
    private const val NOTIFICATION = 7301
    private const val REPORT_MS = 250L

    // Main thread only.
    var running: OwnCallService? = null
      private set
    var screen: OwnCallActivity? = null

    fun start(context: Context, from: Intent) {
      context.startForegroundService(Intent(context, OwnCallService::class.java).putExtras(from))
    }
  }
}
