package chat.dirac.calls

import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import chat.dirac.notifications.DiracNotifications

/**
 * Keeps the call of the page going while Dirac is not on the screen
 * ([CallLife] says when it runs), and holds what belongs to a call that long:
 * its notification, the sound, the processor, the screen at the ear, and the
 * account's sync.
 */
internal class CallService : Service(), CallLife.Service {
  private var shown: OngoingCall? = null

  /** The account that goes on syncing for the call. */
  private var synced: String? = null
  private var sound: CallSound? = null
  private var awake: PowerManager.WakeLock? = null
  private var ear: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val asked = intent?.action?.let { Calls.Ask.entries.firstOrNull { ask -> ask.action == it } }
    // A button of a call that is over by now starts it once more: it goes at once.
    if (!Calls.life.started(this)) stopSelf(startId) else if (asked != null) Calls.ask(asked)
    return START_NOT_STICKY
  }

  override fun foreground(call: OngoingCall, devices: CallLife.Devices): Boolean = try {
    val notification = notification(call)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      startForeground(
        DiracNotifications.ID_CALL,
        notification,
        (if (devices.microphone) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0) or
          (if (devices.camera) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0),
      )
    } else {
      startForeground(DiracNotifications.ID_CALL, notification)
    }
    shown = call
    true
  } catch (error: RuntimeException) {
    // Not in front any more, or a permission taken back just now.
    Log.w(TAG, "Android did not let the call's service run", error)
    false
  }

  override fun show(call: OngoingCall) {
    val sound = sound
    if (sound == null) {
      begin(call)
    } else {
      sound.follow(call)
    }
    sync(call.account)
    if (call == shown) return
    shown = call
    notify(call)
  }

  private fun notify(call: OngoingCall) {
    // Refused notifications take nothing from the call: this one alone is
    // then seen in Android's list of active apps only.
    if (DiracNotifications.granted(this)) {
      getSystemService(android.app.NotificationManager::class.java)
        .notify(DiracNotifications.ID_CALL, notification(call))
    }
  }

  private fun sync(account: String?) {
    if (account == synced) return
    synced = account
    CallSync.syncFor(account)
  }

  private fun begin(call: OngoingCall) {
    sync(call.account)
    val power = getSystemService(PowerManager::class.java)
    // Nothing else keeps the processor running for a silent call.
    awake = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:call").apply {
      setReferenceCounted(false)
      acquire()
    }
    if (power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
      ear = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "$packageName:call-ear").apply {
        setReferenceCounted(false)
      }
    }
    sound = CallSound(this, ::soundChanged).also {
      Calls.sound = it
      it.start(call)
    }
  }

  /**
   * The sound moved, the camera went on or off, or a phone call began or
   * ended, which has the screen to itself: it goes dark at the ear only on
   * the earpiece.
   */
  private fun soundChanged() {
    val sound = sound ?: Calls.sound ?: return
    val dark = !sound.held && sound.current?.kind == Output.Kind.EARPIECE && Calls.life.call?.camera != true
    ear?.let { if (dark) it.acquire() else if (it.isHeld) it.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY) }
    // The page shows no output of a held call, and Android lets who asks for it wait.
    if (!sound.held) Calls.outputsChanged()
  }

  private fun notification(call: OngoingCall) = DiracNotifications.callNotification(
    this, call.account, call.roomId, call.name, call.muted, call.since,
    // Not when Android tells of the phone call: the page needs a moment to turn the devices off.
    held = call.held,
    hangUp = button(Calls.Ask.END),
    microphone = button(if (call.muted) Calls.Ask.UNMUTE else Calls.Ask.MUTE),
  )

  private fun button(ask: Calls.Ask) = PendingIntent.getService(
    this,
    ask.ordinal,
    Intent(this, CallService::class.java).setAction(ask.action),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
  )

  override fun onDestroy() {
    Calls.life.gone(this)
    sound?.stop()
    sound = null
    Calls.sound = null
    ear?.let { if (it.isHeld) it.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY) }
    awake?.let { if (it.isHeld) it.release() }
    sync(null)
    stopForeground(STOP_FOREGROUND_REMOVE)
    Calls.outputsChanged()
    super.onDestroy()
  }

  companion object {
    private const val TAG = "DiracCall"

    internal fun launch(context: Context): Boolean = try {
      // Not `startForegroundService`: the app is in front, and a call that
      // ends right away would owe Android a notification.
      context.startService(Intent(context, CallService::class.java)) != null
    } catch (error: RuntimeException) {
      Log.w(TAG, "Android did not take the call's service", error)
      false
    }

    internal fun stop(context: Context) {
      context.stopService(Intent(context, CallService::class.java))
    }
  }
}
