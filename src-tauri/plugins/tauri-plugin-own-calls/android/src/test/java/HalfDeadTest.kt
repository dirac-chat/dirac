package chat.dirac.owncalls

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class HalfDeadTest {
  private val dead = HalfDead()

  private fun looks(sends: Boolean?, receives: Boolean?, times: Int = 10) = List(times) { dead.look(sends, receives) }

  @Test
  fun `one that only receives is given up after a while`() {
    dead.look(sends = true, receives = null)
    assertEquals(HalfDead.TIMES - 1, looks(sends = false, receives = true).indexOf(true))
  }

  @Test
  fun `one whose way out was not up yet is waited for`() {
    assertFalse(looks(sends = false, receives = true, times = 60).any { it })
    dead.look(sends = true, receives = null)
    dead.anew()
    assertFalse(looks(sends = false, receives = true, times = 60).any { it })
    dead.look(sends = true, receives = null)
    assertEquals(HalfDead.TIMES - 1, looks(sends = false, receives = true).indexOf(true))
  }

  @Test
  fun `one that does neither, sends or has nothing to send is kept`() {
    for ((sends, receives) in listOf(false to false, false to null, true to true, true to false, null to true)) {
      dead.look(sends = true, receives = true)
      assertFalse("$sends $receives", looks(sends, receives).any { it })
    }
  }

  @Test
  fun `one that sends in between begins again`() {
    dead.look(sends = true, receives = true)
    repeat(5) {
      assertFalse(looks(sends = false, receives = true, times = HalfDead.TIMES - 1).any { it })
      assertFalse(dead.look(sends = true, receives = true))
    }
  }
}
