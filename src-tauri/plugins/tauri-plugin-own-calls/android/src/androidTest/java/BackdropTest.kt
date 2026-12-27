package chat.dirac.owncalls

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.util.Log
import android.view.Surface
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.nio.ByteBuffer
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.math.sqrt
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.PeerConnectionFactory
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.VideoProcessor
import livekit.org.webrtc.VideoSink
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * What goes out of a [Backdrop], with the model of the app, for a drawn person
 * in front of a checkered wall, handed over as a camera hands over its frames.
 */
@RunWith(AndroidJUnit4::class)
class BackdropTest {
  /** The brightness of a frame that went out, as it is seen: upright. */
  private class Seen(val width: Int, val height: Int, val at: (Int, Int) -> Int) {
    /** How much the brightness varies in a part of the picture. */
    fun varies(left: Int, top: Int, side: Int): Double {
      val all = (0 until side * side step 3).map { at(left + it % side, top + it / side).toDouble() }
      val mean = all.average()
      return sqrt(all.sumOf { (it - mean) * (it - mean) } / all.size)
    }
  }

  private val context = InstrumentationRegistry.getInstrumentation().targetContext
  private val egl = EglBase.create()
  private val camera = SurfaceTextureHelper.create("camera", egl.eglBaseContext)
  private val surface = Surface(camera.surfaceTexture)
  private val seen = LinkedBlockingQueue<Seen>()
  private val said = LinkedBlockingQueue<String>()
  private var wanted = true

  @Before
  fun load() = PeerConnectionFactory.initialize(
    PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions()
  )

  @After
  fun close() {
    camera.stopListening()
    surface.release()
    camera.dispose()
    egl.release()
  }

  private fun backdrop(of: SurfaceTextureHelper = camera, finder: () -> PersonFinder = { SelfieFinder(context) }) =
    Backdrop({ wanted }, finder, { 0 }) { said.add(it) }.apply {
      setSink(VideoSink { seen.add(look(it)) })
      onCapturerStarted(true)
      of.startListening(::onFrameCaptured)
    }

  private fun look(frame: VideoFrame): Seen {
    val all = frame.buffer.toI420()!!
    val (width, height, stride) = Triple(all.width, all.height, all.strideY)
    val copy = ByteArray(stride * height).also { all.dataY.get(it, 0, minOf(it.size, all.dataY.remaining())) }
    all.release()
    val brightness = { x: Int, y: Int -> copy[y * stride + x].toInt() and 0xff }
    return when (frame.rotation) {
      90 -> Seen(height, width) { x, y -> brightness(y, height - 1 - x) }
      180 -> Seen(width, height) { x, y -> brightness(width - 1 - x, height - 1 - y) }
      270 -> Seen(height, width) { x, y -> brightness(width - 1 - y, x) }
      else -> Seen(width, height, brightness)
    }
  }

  private fun show(rotation: Int = 0, of: Bitmap = PERSON): Seen {
    // A camera's picture is turned the other way, for the rotation to put it right.
    val picture = Bitmap.createBitmap(of, 0, 0, WIDTH, HEIGHT, Matrix().apply { postRotate(-rotation.toFloat()) }, true)
    camera.setFrameRotation(rotation)
    draw(picture)
    return seen.poll(20, TimeUnit.SECONDS) ?: throw AssertionError("no frame came: $said")
  }

  private fun draw(picture: Bitmap, of: SurfaceTextureHelper = camera, on: Surface = surface) {
    of.setTextureSize(picture.width, picture.height)
    val canvas = on.lockCanvas(null)
    canvas.drawBitmap(picture, 0f, 0f, null)
    on.unlockCanvasAndPost(canvas)
  }

  private fun Seen.wall() = listOf(varies(10, 20, 120), varies(580, 60, 120), varies(590, 640, 120))
  private fun Seen.eyes() = varies(SHIFT + 250, 520, 70)

  private fun sharp(one: Seen) = assertTrue("${one.wall()} ${one.eyes()}", one.wall().min() > 30 && one.eyes() > 30)

  private fun allBlurred(one: Seen) = assertTrue("${one.wall()} ${one.eyes()}", one.wall().max() < 8 && one.eyes() < 20)

  @Test
  fun thePersonStaysSharpBeforeABlurredWallHoweverTheDeviceIsHeld() {
    backdrop()
    for (rotation in listOf(0, 90, 180, 270)) {
      val one = show(rotation)
      assertEquals(WIDTH to HEIGHT, one.width to one.height)
      assertTrue("$rotation: the wall ${one.wall()}", one.wall().max() < 8)
      assertTrue("$rotation: the eyes ${one.eyes()}", one.eyes() > 30)
    }
  }

  @Test
  fun allIsBlurredWhereNobodyIsFound() {
    val nobody = object : PersonFinder {
      override fun find(picture: ByteBuffer) = ByteBuffer.allocateDirect(Backdrop.SIDE * Backdrop.SIDE)
      override fun close() {}
    }
    backdrop { nobody }
    allBlurred(show())
  }

  @Test
  fun allIsBlurredWhereFindingFails() {
    backdrop { throw UnsatisfiedLinkError("no such library") }
    allBlurred(show())
    allBlurred(show())
    assertTrue(said.poll()!!.contains("no such library"))
    assertNull("said once", said.poll())
  }

  @Test
  fun allIsBlurredOnceFindingFailsLater() {
    val works = SelfieFinder(context)
    var count = 0
    backdrop {
      object : PersonFinder by works {
        override fun find(picture: ByteBuffer) = if (count++ == 0) works.find(picture) else throw IllegalStateException("gone")
      }
    }
    assertTrue(show().eyes() > 30)
    // It may not look at every frame.
    repeat(4) { show() }
    allBlurred(show())
    allBlurred(show())
  }

  @Test
  fun itIsSwitchedInACall() {
    wanted = false
    backdrop()
    sharp(show())
    wanted = true
    assertTrue(show().wall().max() < 8)
    wanted = false
    sharp(show())
    wanted = true
    assertTrue(show().wall().max() < 8)
  }

  @Test
  fun aCameraThatComesBackIsBlurredAsBefore() {
    val one = backdrop()
    repeat(3) {
      assertTrue(show().wall().max() < 8)
      one.onCapturerStopped()
      one.onCapturerStarted(true)
    }
  }

  @Test
  fun aFrameIsStillReadAfterItsCameraIsGone() {
    val gone = SurfaceTextureHelper.create("another camera", egl.eglBaseContext)
    val on = Surface(gone.surfaceTexture)
    val held = LinkedBlockingQueue<VideoFrame>()
    val one = backdrop(gone)
    one.setSink(VideoSink { it.retain(); held.add(it) })
    draw(PERSON, gone, on)
    val frame = held.poll(20, TimeUnit.SECONDS)!!
    one.onCapturerStopped()
    gone.stopListening()
    gone.dispose()
    val read = LinkedBlockingQueue<Seen>()
    // Of an encoder in software.
    thread(isDaemon = true) {
      read.add(look(frame))
      frame.release()
    }
    val seen = read.poll(10, TimeUnit.SECONDS) ?: throw AssertionError("it is waited for in vain")
    on.release()
    assertTrue("${seen.wall()}", seen.wall().max() < 8)
  }

  @Test
  fun whatWebRTCWantsLeftOutOrSmallerIsSo() {
    for (blurs in listOf(false, true)) {
      wanted = blurs
      val one = backdrop()
      var count = 0
      val done = LinkedBlockingQueue<Int>()
      camera.stopListening()
      camera.startListening { frame ->
        val drop = count++ % 2 == 1
        one.onFrameCaptured(
          frame, VideoProcessor.FrameAdaptationParameters(0, 0, WIDTH, HEIGHT, 360, 640, frame.timestampNs, drop)
        )
        done.add(count)
      }
      repeat(6) {
        draw(PERSON)
        done.poll(20, TimeUnit.SECONDS)!!
      }
      assertEquals("blurred: $blurs", List(3) { 360 to 640 }, seen.map { it.width to it.height })
      seen.clear()
      camera.stopListening()
      one.onCapturerStopped()
    }
  }

  // So slow that only every fourth frame is looked at.
  private fun slow(looks: () -> Unit = {}): PersonFinder {
    val works = SelfieFinder(context)
    return object : PersonFinder by works {
      override fun find(picture: ByteBuffer): ByteBuffer {
        looks()
        Thread.sleep(60)
        return works.find(picture)
      }
    }
  }

  @Test
  fun somebodyWhoMovesQuicklyUncoversNothing() {
    var looks = 0
    backdrop { slow { looks += 1 } }
    val by = 90
    val moved = person(SHIFT + by)
    // Of the wall, where the body was before.
    fun Seen.uncovered() = varies(35, 1000, 75)
    assertTrue(moved.let { Seen(WIDTH, HEIGHT) { x, y -> Color.green(it.getPixel(x, y)) }.uncovered() } > 30)
    assertTrue(show().eyes() > 30)
    // The outline is an old one, and one who does not move is as sharp as before.
    assertTrue(show().eyes() > 30)
    repeat(2) {
      val one = show(of = moved)
      assertTrue("${one.uncovered()}", one.uncovered() < 15)
    }
    assertEquals(1, looks)
    val found = show(of = moved)
    assertEquals(2, looks)
    assertTrue("${found.uncovered()}", found.uncovered() < 15 && found.varies(SHIFT + by + 250, 520, 70) > 30)
  }

  @Test
  fun theFaceOfSomebodyWhoSwaysStaysAsSharp() {
    for (step in listOf(0, 2, 6, 12)) {
      val looked = ArrayList<Int>()
      var frame = 0
      val one = backdrop { slow { looked.add(frame) } }
      val eyes = (0 until 9).map {
        frame = it
        val at = SHIFT + it * step
        show(of = person(at)).run { minOf(varies(at + 255, 520, 70), varies(at + 395, 520, 70)) }
      }
      assertEquals(listOf(0, 4, 8), looked)
      assertTrue("$step px a frame: $eyes", eyes.min() > 0.9 * eyes[0])
      one.onCapturerStopped()
      camera.stopListening()
    }
  }

  @Test
  fun anotherCameraIsLookedAtAtOnce() {
    var looks = 0
    backdrop { slow { looks += 1 } }
    repeat(5) { show() }
    val before = looks
    Thread.sleep(400)
    show()
    assertEquals(before + 1, looks)
    show(90)
    assertEquals(before + 2, looks)
  }

  @Test
  fun whatItCosts() {
    backdrop()
    show()
    val start = System.nanoTime()
    repeat(100) { show() }
    Log.i("dirac", "a hundred blurred frames, drawn and read back: ${(System.nanoTime() - start) / 1_000_000} ms; $said")
  }

  private companion object {
    const val WIDTH = 720
    const val HEIGHT = 1280
    // Not in the middle, so that an outline on the wrong side is noticed.
    const val SHIFT = -60

    val PERSON = person(SHIFT)

    fun person(shift: Int): Bitmap = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888).also { bitmap ->
      val canvas = Canvas(bitmap)
      val paint = Paint(Paint.ANTI_ALIAS_FLAG)
      fun color(value: Int) = paint.apply { color = value }
      for (x in 0 until WIDTH step 20) for (y in 0 until HEIGHT step 20) {
        val light = (x / 20 + y / 20) % 2 == 0
        canvas.drawRect(x.toFloat(), y.toFloat(), x + 20f, y + 20f, color(if (light) Color.rgb(200, 190, 170) else Color.rgb(60, 80, 110)))
      }
      canvas.translate(shift.toFloat(), 0f)
      val (skin, shade, hair) = Triple(Color.rgb(224, 172, 138), Color.rgb(205, 150, 118), Color.rgb(60, 40, 30))
      canvas.drawOval(200f, 300f, 520f, 760f, color(hair))
      canvas.drawRoundRect(RectF(290f, 700f, 430f, 900f), 30f, 30f, color(shade))
      canvas.drawRoundRect(RectF(90f, 850f, 630f, 1500f), 140f, 140f, color(Color.rgb(40, 60, 120)))
      canvas.drawOval(225f, 370f, 495f, 770f, color(skin))
      canvas.drawArc(RectF(215f, 330f, 505f, 600f), 180f, 180f, true, color(hair))
      for (x in listOf(290f, 430f)) {
        canvas.drawOval(x - 28, 540f, x + 28, 570f, color(Color.WHITE))
        canvas.drawOval(x - 12, 543f, x + 12, 567f, color(Color.rgb(50, 30, 20)))
      }
      canvas.drawArc(RectF(310f, 660f, 410f, 710f), 0f, 180f, true, color(Color.rgb(180, 70, 70)))
    }
  }
}
