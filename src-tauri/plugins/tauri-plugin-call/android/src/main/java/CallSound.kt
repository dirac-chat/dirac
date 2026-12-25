package chat.dirac.calls

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import androidx.annotation.RequiresApi

/**
 * The sound of a call: other apps' music stops for it and comes back, and it
 * goes where [SoundRoute] says. The phone is in call mode for as long. On some
 * phones the webview does that too, only while it has the microphone open, and
 * on others never; and it picks a place of its own (a headset, else the
 * speaker) whenever it opens the microphone. Both are put right here when
 * Android says they changed, and nothing else of its sound is touched.
 */
internal class CallSound(
  context: Context,
  private val changed: () -> Unit,
) {
  private val audio = context.getSystemService(AudioManager::class.java)
  private val handler = Handler(Looper.getMainLooper())
  private val route = SoundRoute()
  private val hold = PhoneHold(Calls::ask)
  private var call: OngoingCall? = null

  /** The choice Android did not take, until something else changes. */
  private var refused: Output? = null

  // For the length of the call only: who had the sound before gets it back.
  // Losing it (a phone that rings, music the user starts) changes nothing
  // here: the call goes on. A phone call that is taken shows in the mode.
  private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
    )
    .setOnAudioFocusChangeListener({ }, handler)
    .build()

  /** The mode Android told last. */
  private var told = AudioManager.MODE_NORMAL

  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = moved()

    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = moved()
  }

  private val movedListener: Any? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      AudioManager.OnCommunicationDeviceChangedListener { if (!phoneHasIt) apply() }
    } else {
      null
    }

  private val modes: Any? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      AudioManager.OnModeChangedListener { modeChanged(it) }
    } else {
      null
    }

  /**
   * Android 10 and 11 tell nobody that the mode changed. Looked for beside the
   * main thread: Android lets who asks wait while it moves the sound.
   */
  private var watcher: HandlerThread? = null

  private fun watch() {
    val thread = HandlerThread("dirac-call-mode").apply { start() }
    watcher = thread
    val beside = Handler(thread.looper)
    beside.post(object : Runnable {
      private var last: Int? = null

      override fun run() {
        val mode = audio.mode
        // Also while it is nobody's: call mode is asked for until Android gives it.
        if (mode != last || mode == AudioManager.MODE_NORMAL) handler.post { modeChanged(mode) }
        last = mode
        beside.postDelayed(this, WATCH_MS)
      }
    })
  }

  /** Whether a phone call holds the call. */
  val held: Boolean get() = hold.held

  val outputs: List<Output> get() = route.outputs

  /** Where the sound goes now. */
  val current: Output?
    get() {
      val picked = call?.let(route::pick)
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return picked
      val id = audio.communicationDevice?.id
      return route.outputs.firstOrNull { it.id == id } ?: picked
    }

  fun start(call: OngoingCall) {
    this.call = call
    audio.requestAudioFocus(focus)
    callMode()
    route.available(available(), initial = true)
    audio.registerAudioDeviceCallback(devices, handler)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audio.addOnCommunicationDeviceChangedListener({ handler.post(it) }, listener())
      audio.addOnModeChangedListener({ handler.post(it) }, modeListener())
    } else {
      watch()
    }
    told = audio.mode
    hold.begin(told)
    apply()
  }

  fun follow(call: OngoingCall) {
    val another = call.id != this.call?.id
    this.call = call
    if (another) hold.begin(audio.mode)
    callMode()
    if (another) look() else apply()
  }

  /** The user chose; whether the sound went there. */
  fun choose(id: Int): Boolean {
    val before = route.copyOfChoice()
    refused = null
    if (!route.choose(id)) return false
    if (apply()) return true
    route.restore(before)
    apply()
    return false
  }

  fun stop() {
    call = null
    watcher?.quit()
    watcher = null
    audio.unregisterAudioDeviceCallback(devices)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audio.removeOnCommunicationDeviceChangedListener(listener())
      audio.removeOnModeChangedListener(modeListener())
      audio.clearCommunicationDevice()
    } else {
      before12(null)
    }
    audio.mode = AudioManager.MODE_NORMAL
    audio.abandonAudioFocusRequest(focus)
  }

  /**
   * Android has [mode] now. When a phone call is taken Android moves the sound for up to a second,
   * and lets whoever asks it anything wait for that. The page hears of the hold by this thread, so
   * nothing is asked here until the call goes on.
   */
  private fun modeChanged(mode: Int) {
    // Told once more after the end.
    if (call == null) return
    val rang = told == AudioManager.MODE_RINGTONE && mode != told
    told = mode
    val before = hold.held
    hold.mode(mode)
    val turned = before != hold.held
    if (hold.held) {
      if (turned) changed()
      return
    }
    // After the page has heard of it.
    handler.post {
      if (call == null || hold.held) return@post
      callMode()
      if (turned || rang) look()
    }
  }

  /** Call mode, unless a phone call or another app's call has the phone. */
  private fun callMode() {
    if (call != null && !phoneHasIt && audio.mode == AudioManager.MODE_NORMAL) {
      audio.mode = AudioManager.MODE_IN_COMMUNICATION
    }
  }

  /**
   * Whether the phone rings or a phone call holds the call. The first may be answered at any
   * moment, and Android moves the sound before it tells that. All is looked at after it.
   */
  private val phoneHasIt get() = hold.held || told == AudioManager.MODE_RINGTONE

  private fun moved() {
    if (!phoneHasIt) look()
  }

  private fun look() {
    refused = null
    route.available(available())
    apply()
  }

  /** Puts the sound where it belongs; whether it is there. */
  private fun apply(): Boolean {
    val call = call ?: return false
    val picked = route.pick(call)
    // Where the sound goes is the phone call's to say.
    if (hold.held || audio.mode == AudioManager.MODE_IN_CALL) {
      changed()
      return false
    }
    val there = picked != null && picked != refused && put(picked)
    // Not asked again until something changes: Android would be told so in
    // turn, over and over.
    if (picked != null && !there) refused = picked
    changed()
    return there
  }

  private fun put(output: Output): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return before12(output)
    if (audio.communicationDevice?.id == output.id) return true
    val device = audio.availableCommunicationDevices.firstOrNull { it.id == output.id } ?: return false
    return try {
      audio.setCommunicationDevice(device)
    } catch (error: IllegalArgumentException) {
      // Gone just now.
      false
    }
  }

  /** Android 10 and 11 know the speaker, the Bluetooth headset, and the rest by themselves. */
  @Suppress("DEPRECATION")
  private fun before12(output: Output?): Boolean {
    val bluetooth = output?.kind == Output.Kind.BLUETOOTH
    if (bluetooth != audio.isBluetoothScoOn) {
      if (bluetooth) audio.startBluetoothSco() else audio.stopBluetoothSco()
      audio.isBluetoothScoOn = bluetooth
    }
    val speaker = output?.kind == Output.Kind.SPEAKER
    if (audio.isSpeakerphoneOn != speaker) audio.isSpeakerphoneOn = speaker
    return true
  }

  private fun available(): List<Output> {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      return audio.availableCommunicationDevices.mapNotNull(::output)
    }
    // One of each: a headset lists its microphone's side and its others apart.
    return audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      .filter { it.type != AudioDeviceInfo.TYPE_BLUETOOTH_A2DP }
      .mapNotNull(::output)
      .distinctBy { it.kind }
  }

  private fun output(device: AudioDeviceInfo): Output? {
    val kind = when (device.type) {
      AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> Output.Kind.EARPIECE
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> Output.Kind.SPEAKER
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_USB_DEVICE -> Output.Kind.WIRED
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_BLE_SPEAKER,
      AudioDeviceInfo.TYPE_HEARING_AID -> Output.Kind.BLUETOOTH
      else -> return null
    }
    // Android gives the phone's model where a device has no name.
    val name = device.productName?.toString()?.trim()?.takeIf {
      kind == Output.Kind.BLUETOOTH && it.isNotEmpty() && it != Build.MODEL
    }
    return Output(device.id, kind, name)
  }

  @RequiresApi(Build.VERSION_CODES.S)
  private fun listener() = movedListener as AudioManager.OnCommunicationDeviceChangedListener

  @RequiresApi(Build.VERSION_CODES.S)
  private fun modeListener() = modes as AudioManager.OnModeChangedListener

  private companion object {
    const val WATCH_MS = 200L
  }
}
