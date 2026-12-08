package chat.dirac.notifications

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TapsTakenTest {
  private var stored: String? = null
  private fun taps(keep: Int = TapsTaken.KEEP) = TapsTaken({ stored }, { stored = it }, keep)

  @Test
  fun aTapTakenOnceIsKnownInALaterRun() {
    assertFalse(taps().taken("a"))
    taps().take("a")
    // A new process reads what the last one kept.
    assertTrue(taps().taken("a"))
    assertFalse(taps().taken("b"))
  }

  @Test
  fun onlyTheNewestAreKept() {
    val taps = taps(keep = 2)
    taps.take("a")
    taps.take("b")
    taps.take("c")
    assertFalse(taps.taken("a"))
    assertTrue(taps.taken("b"))
    assertTrue(taps.taken("c"))
    // Taken again, it counts as the newest.
    taps.take("b")
    taps.take("d")
    assertTrue(taps.taken("b"))
    assertFalse(taps.taken("c"))
  }
}
