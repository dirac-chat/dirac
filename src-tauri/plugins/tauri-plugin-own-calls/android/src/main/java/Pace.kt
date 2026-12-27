package chat.dirac.owncalls

/**
 * How often something costly is done, so that a call does not suffer for it:
 * for every frame, every second or every fourth, by how long it takes here
 * and by how hot the device is (`PowerManager.THERMAL_STATUS_*`).
 */
internal class Pace(private val heat: () -> Int) {
  /** What it takes, in milliseconds: the last ones count the most. */
  var typical = 0.0
    private set
  var looks = 0
    private set
  private var hot = 0

  val every: Int
    get() = when {
      hot >= SEVERE || typical > 2 * EASY_MS -> 4
      hot >= MODERATE || typical > EASY_MS -> 2
      else -> 1
    }

  fun took(ms: Double) {
    typical = if (looks == 0) ms else typical * 0.9 + ms * 0.1
    // Asks another process.
    if (looks % 30 == 0) hot = heat()
    looks += 1
  }

  companion object {
    /** Of the 33 ms between two frames. */
    const val EASY_MS = 12.0
    const val MODERATE = 2
    const val SEVERE = 3
  }
}
