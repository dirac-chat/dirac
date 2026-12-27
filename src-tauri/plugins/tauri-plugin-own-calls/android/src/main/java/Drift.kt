package chat.dirac.owncalls

import java.nio.ByteBuffer
import kotlin.math.abs

/**
 * How far a person moved since they were last looked for: the outline found
 * then is that much off by now. Told from two pictures of [CELLS] by [CELLS]
 * pixels, otherwise as [PersonFinder] gets them. A change of light alone is
 * no movement.
 */
internal class Drift {
  private val then = IntArray(CELLS * CELLS)
  private val now = IntArray(CELLS * CELLS)
  // Those of the person that are compared.
  private val person = IntArray(CELLS * CELLS)
  private var size = 0
  private val bytes = ByteArray(CELLS * CELLS * 4)

  /** By which part of the picture's width and height; down is up from zero, as the picture's rows are. */
  var across = 0f
    private set
  var down = 0f
    private set

  /** The person was looked for in this picture, and found there: as [PersonFinder.find] says. */
  fun found(picture: ByteBuffer, outline: ByteBuffer) {
    read(picture, then)
    size = 0
    for (y in 0 until CELLS) for (x in y % 2 until CELLS step 2) {
      val middle = (y * CELL + CELL / 2) * Backdrop.SIDE + x * CELL + CELL / 2
      if (outline.get(middle).toInt() and 0xff > 128) person[size++] = y * CELLS + x
    }
    // Some of them will do, from all over.
    val step = size / ENOUGH + 1
    size = (0 until size step step).onEachIndexed { at, one -> person[at] = person[one] }.count()
    stop()
  }

  fun stop() {
    across = 0f
    down = 0f
  }

  /** The person is in this picture, too. */
  fun since(picture: ByteBuffer) {
    read(picture, now)
    // Of the whole picture: the exposure, or a lamp.
    val light = (now.sum() - then.sum()) / now.size
    var best = Long.MAX_VALUE
    var (bestX, bestY) = 0 to 0
    fun look(x: Int, y: Int) {
      // Of those that fit equally well, as on a plain shirt, the nearest.
      val off = off(x, y, light) * 256 + abs(x) + abs(y)
      if (off < best) {
        best = off
        bestX = x
        bestY = y
      }
    }
    for (y in -REACH..REACH step 2) for (x in -REACH..REACH step 2) look(x, y)
    val (nearX, nearY) = bestX to bestY
    for (y in -1..1) for (x in -1..1) look(nearX + x, nearY + y)
    across = bestX / CELLS.toFloat()
    down = bestY / CELLS.toFloat()
  }

  /** How little the person of then looks like what is this far from there now. */
  private fun off(x: Int, y: Int, light: Int): Long {
    var (sum, count) = 0L to 0
    for (at in 0 until size) {
      val cell = person[at]
      val (column, row) = cell % CELLS + x to cell / CELLS + y
      if (column !in 0 until CELLS || row !in 0 until CELLS) continue
      sum += abs(now[row * CELLS + column] - light - then[cell])
      count += 1
    }
    // Hardly anything of them would be left in the picture.
    return if (count * 2 < size || count == 0) Int.MAX_VALUE.toLong() else sum * 16 / count
  }

  /** The brightness: green says enough of it. */
  private fun read(picture: ByteBuffer, into: IntArray) {
    picture.rewind()
    picture.get(bytes)
    for (at in into.indices) into[at] = bytes[at * 4 + 1].toInt() and 0xff
  }

  companion object {
    /** So many pixels of the finder's picture are one here, across and down. */
    private const val CELL = 4
    const val CELLS = Backdrop.SIDE / CELL
    private const val ENOUGH = 400
    // An eighth of the picture and a little: nobody is that quick within three frames.
    private const val REACH = 10
  }
}
