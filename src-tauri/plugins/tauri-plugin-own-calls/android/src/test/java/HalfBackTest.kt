package chat.dirac.owncalls

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class HalfBackTest {
  private val back = HalfBack()

  private fun looks(times: Int, missing: Int = 0, signals: Boolean = true) =
    List(times) { back.look(signals, missing) }

  @Test
  fun `one that is whole stays`() {
    assertFalse(looks(60).any { it })
  }

  @Test
  fun `without signalling it is given up, also with everything published`() {
    assertEquals(HalfBack.DEAF_TIMES - 1, looks(20, signals = false).indexOf(true))
  }

  @Test
  fun `signalling that is away for a moment is none that is gone`() {
    repeat(5) {
      assertFalse(looks(HalfBack.DEAF_TIMES - 1, signals = false).any { it })
      assertFalse(looks(1).any { it })
    }
  }

  @Test
  fun `what does not come is waited for a while`() {
    assertEquals(HalfBack.TIMES - 1, looks(20, missing = 1).indexOf(true))
  }

  @Test
  fun `one after the other has its time`() {
    assertFalse(looks(HalfBack.TIMES - 1, missing = 2).any { it })
    assertFalse(looks(HalfBack.TIMES, missing = 1).any { it })
    assertFalse(looks(60).any { it })
  }

  @Test
  fun `what is switched on later has all of its time`() {
    looks(5)
    assertEquals(HalfBack.TIMES - 1, looks(20, missing = 1).indexOf(true))
  }

  @Test
  fun `while the network is away nothing counts`() {
    looks(HalfBack.DEAF_TIMES - 1, missing = 1, signals = false)
    back.anew()
    assertFalse(looks(HalfBack.DEAF_TIMES - 1, missing = 1, signals = false).any { it })
  }
}
