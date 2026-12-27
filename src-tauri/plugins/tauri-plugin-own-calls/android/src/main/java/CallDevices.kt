package chat.dirac.owncalls

/**
 * What the user chose for the microphone, the camera and the sound, and what
 * of it is on. A phone call holds the call: until it is over nothing is on,
 * and then all is as chosen, also what was chosen meanwhile. It knows nothing
 * of connections, so that choice, refusals and hold outlive each of them.
 * [changed] hears of every change. Main thread only.
 */
internal class CallDevices(
  microphone: Boolean,
  camera: Boolean,
  private var sound: Boolean = true,
  held: Boolean = false,
  private val changed: () -> Unit
) {
  enum class Device { MICROPHONE, CAMERA }

  /** Why the call does not get a device that is chosen. */
  enum class Refusal { BLOCKED, UNAVAILABLE }

  private val chosen = HashSet<Device>()
  private val refusals = HashMap<Device, Refusal>()

  /** Whether a phone call holds the call. */
  var held = held
    private set

  init {
    if (microphone) chosen += Device.MICROPHONE
    if (camera) chosen += Device.CAMERA
  }

  /** Whether the others hear, or see, the user but for a hold. */
  fun chosen(device: Device) = device in chosen && device !in refusals

  fun on(device: Device) = chosen(device) && !held

  val soundChosen: Boolean get() = sound

  /** Whether the others are heard. */
  val hears: Boolean get() = sound && !held

  /** The devices that are chosen and not given. */
  val refused: Map<Device, Refusal> get() = HashMap(refusals)

  /**
   * The user's own word, which also asks again for what was refused; `why` says that it is
   * again. Who speaks hears too.
   */
  fun choose(device: Device, on: Boolean, why: Refusal? = null) = change {
    if (why == null) refusals -= device else refusals[device] = why
    if (on) chosen += device else chosen -= device
    if (on && device == Device.MICROPHONE && why == null) sound = true
  }

  /** Who hears nobody is not heard either; hearing again leaves the microphone off. */
  fun chooseSound(on: Boolean) = change {
    sound = on
    if (!on) chosen -= Device.MICROPHONE
  }

  /** The system gave no device. What is off by now, or held, was not refused. */
  fun refuse(device: Device, why: Refusal) = change {
    if (on(device)) refusals[device] = why
  }

  /** The user tries the call once more, and with it what was refused. */
  fun askAgain() = change { refusals.clear() }

  fun hold() = change { held = true }

  fun resume() = change { held = false }

  private fun change(act: () -> Unit) {
    val before = state()
    act()
    if (state() != before) changed()
  }

  private fun state() = listOf(HashSet(chosen), HashMap(refusals), sound, held)
}
