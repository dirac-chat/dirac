package chat.dirac.calls

/**
 * When a call has its foreground service, and with what: decided here, done
 * by Android ([Android], [Service]). The service is there exactly while the
 * page has a call and Android lets it run. Main thread only.
 *
 * Android lets a service use the microphone or the camera in the background
 * only when it was started while the app was in front, with the permission
 * given, and refuses one that names a device without it. So it names what the
 * user has allowed, and the other device once that is allowed too. A call
 * with neither has no service, and it is tried again with every change of the
 * call and whenever the app comes to the front.
 */
internal class CallLife(private val android: Android) {
  /** What a service may use in the background. */
  data class Devices(val microphone: Boolean, val camera: Boolean) {
    val any get() = microphone || camera
  }

  interface Android {
    fun microphoneAllowed(): Boolean
    fun cameraAllowed(): Boolean

    /** Asks Android for the service, which then calls [started]; whether it takes it. */
    fun launch(): Boolean
    fun stop()
  }

  interface Service {
    /** Runs in the foreground with [devices], one at least; whether it does. */
    fun foreground(call: OngoingCall, devices: Devices): Boolean

    /** Shows and follows the call as it is now. */
    fun show(call: OngoingCall)
  }

  var call: OngoingCall? = null
    private set
  private var service: Service? = null
  private var devices = Devices(microphone = false, camera = false)
  private var launching = false

  /** Whether the call goes on when the app leaves the screen. */
  val running: Boolean get() = service != null

  /** The page's call as it is now; one with another ID takes the place of the one before. */
  fun set(next: OngoingCall) {
    call = next
    val service = service
    if (service == null) {
      launch()
      return
    }
    val wanted = devicesOf(next)
    if (!wanted.any) {
      leave()
      return
    }
    name(service, next, wanted)
    service.show(next)
  }

  /** The call is over; with an [id], only if it is that one. */
  fun end(id: String? = null) {
    if (id != null && id != call?.id) return
    call = null
    leave()
  }

  /**
   * The app is in front: Android may now take a service, or a device of it,
   * that it refused while the app was off the screen.
   */
  fun cameToFront() {
    val call = call ?: return
    val service = service
    if (service == null) launch() else name(service, call, devicesOf(call))
  }

  /** The service is there. Whether it stays: not without a call. */
  fun started(service: Service): Boolean {
    launching = false
    val call = call ?: return false
    if (this.service === service) return true
    val all = devicesOf(call)
    // Without the camera rather than not at all.
    val runs = listOf(all, all.copy(camera = false)).distinct()
      .firstOrNull { it.any && service.foreground(call, it) } ?: return false
    this.service = service
    devices = runs
    service.show(call)
    return true
  }

  /** The service is gone, whoever stopped it. */
  fun gone(service: Service) {
    if (this.service !== service) return
    this.service = null
  }

  // Android may refuse a device to a service that did not have it as the app
  // was in front. The call goes on as it was.
  private fun name(service: Service, call: OngoingCall, wanted: Devices) {
    if (wanted.any && wanted != devices && service.foreground(call, wanted)) devices = wanted
  }

  private fun devicesOf(call: OngoingCall) =
    Devices(android.microphoneAllowed(), call.camera && android.cameraAllowed())

  private fun launch() {
    val call = call ?: return
    if (!launching && devicesOf(call).any) launching = android.launch()
  }

  /** Without the service, which Android ends; the next one is another. */
  private fun leave() {
    if (service != null || launching) android.stop()
    service = null
    launching = false
  }
}
