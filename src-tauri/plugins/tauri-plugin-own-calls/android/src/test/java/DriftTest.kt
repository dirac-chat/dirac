package chat.dirac.owncalls

import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Test

class DriftTest {
  private val drift = Drift()

  private val person = { x: Int, y: Int -> x in 90..160 && y in 60..255 }

  private fun brightness(x: Int, y: Int, across: Int, down: Int): Int {
    val (px, py) = x - across to y - down
    return when {
      !person(px, py) -> if ((x / 7 + y / 4) % 2 == 0) 190 else 80
      py < 130 && (px in 105..115 || px in 135..145) && py in 90..95 -> 30
      py < 130 -> 170
      else -> 60
    }
  }

  /** A checkered wall that stays, and somebody with a face before it. */
  private fun picture(across: Int = 0, down: Int = 0, light: Int = 0) =
    ByteBuffer.allocateDirect(Drift.CELLS * Drift.CELLS * 4).apply {
      val cell = SIDE / Drift.CELLS
      for (y in 0 until Drift.CELLS) for (x in 0 until Drift.CELLS) {
        val mean = (0 until cell * cell).map { brightness(x * cell + it % cell, y * cell + it / cell, across, down) }.average()
        put((y * Drift.CELLS + x) * 4 + 1, (mean.toInt() + light).coerceIn(0, 255).toByte())
      }
    }

  private val outline = ByteBuffer.allocateDirect(SIDE * SIDE).apply {
    for (y in 0 until SIDE) for (x in 0 until SIDE) if (person(x, y)) put(y * SIDE + x, 255.toByte())
  }

  private fun moved(across: Int, down: Int, light: Int = 0): Pair<Int, Int> {
    drift.found(picture(), outline)
    drift.since(picture(across, down, light))
    return (drift.across * SIDE).toInt() to (drift.down * SIDE).toInt()
  }

  @Test
  fun whoSitsStillDoesNotMove() {
    assertEquals(0 to 0, moved(0, 0))
  }

  @Test
  fun aMovementIsMeasuredInEveryDirection() {
    for ((across, down) in listOf(32 to 0, -32 to 0, 0 to 24, 0 to -24, 16 to -12, -40 to 8)) {
      assertEquals(across to down, moved(across, down))
    }
  }

  @Test
  fun aLampIsNoMovement() {
    assertEquals(0 to 0, moved(0, 0, light = 45))
    assertEquals(0 to 0, moved(0, 0, light = -25))
    assertEquals(16 to 0, moved(16, 0, light = 30))
  }

  @Test
  fun aNewLookStartsAnew() {
    moved(32, 0)
    drift.found(picture(), outline)
    assertEquals(0f to 0f, drift.across to drift.down)
  }

  @Test
  fun nobodyDoesNotMove() {
    drift.found(picture(), ByteBuffer.allocateDirect(SIDE * SIDE))
    drift.since(picture(32, 0))
    assertEquals(0f to 0f, drift.across to drift.down)
  }

  private companion object {
    const val SIDE = Backdrop.SIDE
  }
}
