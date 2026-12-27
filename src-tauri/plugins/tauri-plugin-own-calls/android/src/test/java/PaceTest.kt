package chat.dirac.owncalls

import org.junit.Assert.assertEquals
import org.junit.Test

class PaceTest {
  private var heat = 0
  private val pace = Pace { heat }

  private fun take(ms: Double, times: Int = 60) = repeat(times) { pace.took(ms) }

  @Test
  fun whatIsQuickIsDoneForEveryFrame() {
    assertEquals(1, pace.every)
    take(8.0)
    assertEquals(1, pace.every)
  }

  @Test
  fun whatTakesLongIsDoneLessOften() {
    take(20.0)
    assertEquals(2, pace.every)
    take(40.0)
    assertEquals(4, pace.every)
    take(5.0)
    assertEquals(1, pace.every)
  }

  @Test
  fun oneSlowFrameChangesNothing() {
    take(8.0)
    pace.took(45.0)
    assertEquals(1, pace.every)
  }

  @Test
  fun aHotDeviceIsSpared() {
    heat = Pace.MODERATE
    take(5.0)
    assertEquals(2, pace.every)
    heat = Pace.SEVERE
    take(5.0)
    assertEquals(4, pace.every)
    heat = 0
    take(5.0)
    assertEquals(1, pace.every)
  }
}
