package chat.dirac.calls

/**
 * When a call has its foreground service, and with what: decided here, done
 * by Android ([Android], [Service]). The service is there exactly while the
 * page has a call and Android lets it run. Main thread only.
 *
 * Android lets a service use the microphone in the background only when it
 * was started while the app was in front, with the permission given. A call
 * whose user has not given it yet (one that starts muted) has none, and it is
 * tried again whenever the app comes to the front.
 */
internal class CallLife(private val android: Android) {
  interface Android {
    fun microphoneAllowed(): Boolean
    fun cameraAllowed(): Boolean

    /** Asks Android for the service, which then calls [started]; whether it takes it. */
    fun launch(): Boolean
    fun stop()
  }

  interface Service {
    /** Runs in the foreground with the microphone, and the camera if [camera]; whether it does. */
    fun foreground(call: OngoingCall, camera: Boolean): Boolean

    /** Shows and follows the call as it is now. */
    fun show(call: OngoingCall)
  }

  var call: OngoingCall? = null
    private set
  private var service: Service? = null
  private var camera = false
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
    val camera = wantsCamera(next)
    // Android may refuse the camera to a service that did not have it as the
    // app was in front. The call goes on as it was.
    if (camera != this.camera && service.foreground(next, camera)) this.camera = camera
    service.show(next)
  }

  /** The call is over; with an [id], only if it is that one. */
  fun end(id: String? = null) {
    if (id != null && id != call?.id) return
    call = null
    if (service != null || launching) android.stop()
    launching = false
  }

  /** The app is in front: a service Android did not let run before may now. */
  fun cameToFront() {
    if (call != null && service == null) launch()
  }

  /** The service is there. Whether it stays: not without a call. */
  fun started(service: Service): Boolean {
    launching = false
    val call = call ?: return false
    if (this.service === service) return true
    val camera = wantsCamera(call)
    // Without the camera rather than not at all.
    val runs = service.foreground(call, camera)
    if (!runs && !(camera && service.foreground(call, false))) return false
    this.service = service
    this.camera = runs && camera
    service.show(call)
    return true
  }

  /** The service is gone, whoever stopped it. */
  fun gone(service: Service) {
    if (this.service !== service) return
    this.service = null
    camera = false
  }

  private fun wantsCamera(call: OngoingCall) = call.camera && android.cameraAllowed()

  private fun launch() {
    if (!launching && android.microphoneAllowed()) launching = android.launch()
  }
}
