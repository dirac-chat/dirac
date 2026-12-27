package chat.dirac.owncalls

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallPicturesTest {
  private val shapes = listOf(1280 to 720, 720 to 1280, 640 to 480)
  private val rooms = listOf(800 to 360, 360 to 800, 100 to 100, 720 to 1200)

  @Test
  fun `the view has the shape of the picture in any tile`() {
    for (shape in shapes) for (room in rooms) for (whole in listOf(true, false)) {
      val view = around(shape, room, whole)
      assertTrue("$shape in $room: $view", sameShape(shape, view))
    }
  }

  @Test
  fun `a tile is filled, and a whole picture lies in it`() {
    for (shape in shapes) for (room in rooms) {
      val filled = around(shape, room, false)
      assertTrue(filled.first >= room.first && filled.second >= room.second)
      assertTrue(filled.first == room.first || filled.second == room.second)
      val whole = around(shape, room, true)
      assertTrue(whole.first <= room.first && whole.second <= room.second)
    }
  }

  @Test
  fun `a picture of an odd shape makes no view larger than its tile`() {
    for (shape in listOf(1280 to 16, 16 to 1280, 4000 to 1)) {
      val (wide, high) = around(shape, 1080 to 1900, false)
      assertTrue("$shape: $wide by $high", wide in 1..1080 && high in 1..1900)
    }
  }

  @Test
  fun `before the first frame the view is as large as the tile`() {
    assertEquals(180 to 300, around(0 to 0, 180 to 300, false))
  }

  @Test
  fun `a picture that comes smaller has the same shape, and a turned one another`() {
    assertTrue(sameShape(1280 to 720, 320 to 180))
    assertTrue(sameShape(1280 to 720, 426 to 240))
    assertFalse(sameShape(1280 to 720, 720 to 1280))
    assertFalse(sameShape(1280 to 720, 640 to 480))
    assertFalse(sameShape(0 to 0, 640 to 480))
  }
}
