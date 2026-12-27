package chat.dirac.owncalls

import android.graphics.Matrix
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.nio.ByteBuffer
import java.util.Locale
import livekit.org.webrtc.GlShader
import livekit.org.webrtc.GlTextureFrameBuffer
import livekit.org.webrtc.GlUtil
import livekit.org.webrtc.RendererCommon
import livekit.org.webrtc.TextureBufferImpl
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.VideoProcessor
import livekit.org.webrtc.VideoSink
import livekit.org.webrtc.YuvConverter

/** Finds the person in a picture. On one thread. */
internal interface PersonFinder {
  /**
   * `picture` is [Backdrop.SIDE] by [Backdrop.SIDE] pixels of four bytes, red first, its top row
   * first. The answer has a byte for each, 255 where the person is, and lasts until the next.
   */
  fun find(picture: ByteBuffer): ByteBuffer
  fun close()
}

/**
 * Between a camera and those who see it: blurs all but the person while
 * [wanted], and hands every frame on as it is while not.
 *
 * What is wanted blurred never goes out otherwise. Without knowing where the
 * person is, all of a frame is blurred, and one that cannot be painted is left
 * out. The person is looked for on the camera's own thread, so that the frame
 * and the outline belong together, and less often where that takes long or the
 * device is hot ([Pace]): then the outline is up to three frames old, but
 * never one of another camera. It is moved along with the person ([Drift]),
 * and only what is inside before and after stays sharp, so that somebody who
 * moves quickly uncovers nothing.
 */
internal class Backdrop(
  private val wanted: () -> Boolean,
  private val finder: () -> PersonFinder,
  private val heat: () -> Int,
  private val say: (String) -> Unit
) : VideoProcessor {
  @Volatile private var sink: VideoSink? = null
  @Volatile private var runs = false
  // The camera's thread, whose OpenGL context the painter lives in.
  @Volatile private var thread: Handler? = null
  private var painter: Painter? = null
  private var failing = false
  // After a failure, when the next frame is tried.
  private var again = 0L

  override fun setSink(sink: VideoSink?) {
    this.sink = sink
  }

  override fun onCapturerStarted(success: Boolean) {
    runs = true
  }

  // On any thread. Frames under way may still come after it.
  override fun onCapturerStopped() {
    runs = false
    thread?.post { if (!runs) letGo() }
  }

  override fun onFrameCaptured(frame: VideoFrame) {
    if (!wanted()) {
      letGo()
      sink?.onFrame(frame)
      return
    }
    if (!runs || SystemClock.elapsedRealtime() < again) return
    val blurred = try {
      paint(frame).also { failing = false }
    } catch (error: RuntimeException) {
      if (!failing) say("a frame could not be blurred: $error")
      failing = true
      again = SystemClock.elapsedRealtime() + 1000
      letGo()
      null
    } ?: return
    sink?.onFrame(blurred)
    blurred.release()
  }

  private fun paint(frame: VideoFrame): VideoFrame? {
    val picture = frame.buffer as? VideoFrame.TextureBuffer ?: return null
    if (picture.type != VideoFrame.TextureBuffer.Type.OES) return null
    val here = painter ?: Painter(Handler(Looper.myLooper()!!)).also {
      painter = it
      thread = it.thread
    }
    return here.paint(picture, frame.rotation, frame.timestampNs)?.let { VideoFrame(it, frame.rotation, frame.timestampNs) }
  }

  private fun letGo() {
    painter?.release()
    painter = null
  }

  /** All that is held for blurring. Made, used and released on [thread]. */
  private inner class Painter(val thread: Handler) {
    private val shrink = Pass(PICTURE)
    private val blur = Pass(BLUR)
    private val join = Pass(JOIN)
    private val small = List(2) { GlTextureFrameBuffer(GLES20.GL_RGBA) }
    private val looked = GlTextureFrameBuffer(GLES20.GL_RGBA)
    private val pixels = ByteBuffer.allocateDirect(SIDE * SIDE * 4)
    private val fewer = GlTextureFrameBuffer(GLES20.GL_RGBA)
    private val few = ByteBuffer.allocateDirect(Drift.CELLS * Drift.CELLS * 4)
    private val outline = GlUtil.generateTexture(GLES20.GL_TEXTURE_2D)
    private var outlined = false
    private var person: PersonFinder? = try { finder() } catch (error: Throwable) { lost(error) }
    private val pace = Pace(heat)
    private val drift = Drift()
    // What following the person takes, in milliseconds.
    private var follows = 0.0
    private var count = 0
    private var shaped: Any? = null
    private var last = 0L
    // Those handed out come back when the last who reads them is done.
    private val free = ArrayDeque<GlTextureFrameBuffer>()
    private var made = 0
    private var released = false
    private val yuv = YuvConverter()

    // It is not looked for again before blurring is switched on again.
    private fun lost(error: Throwable): PersonFinder? {
      say("the person cannot be found: $error")
      outlined = false
      return null
    }

    fun paint(picture: VideoFrame.TextureBuffer, rotation: Int, at: Long): VideoFrame.Buffer? {
      // Another camera, or the device turned: the outline there is says nothing of this one.
      val shape = Triple(picture.width, picture.height, rotation)
      if (shape != shaped || at - last !in 0..PAUSE_NS) count = 0
      shaped = shape
      last = at
      val into = free.removeFirstOrNull() ?: if (made < AT_ONCE) {
        made += 1
        GlTextureFrameBuffer(GLES20.GL_RGBA)
      } else return null
      try {
        draw(picture, rotation, into)
      } catch (error: RuntimeException) {
        into.release()
        made -= 1
        throw error
      } finally {
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0)
      }
      // The camera's thread, on which this is read and given back, lasts as
      // long as somebody has one of its frames.
      picture.retain()
      return TextureBufferImpl(
        picture.width, picture.height, VideoFrame.TextureBuffer.Type.RGB, into.textureId, Matrix(), thread, yuv
      ) {
        thread.post {
          back(into)
          picture.release()
        }
      }
    }

    private fun draw(picture: VideoFrame.TextureBuffer, rotation: Int, into: GlTextureFrameBuffer) {
      val (upright, inverse) = upright(rotation)
      drift.stop()
      if (count++ % pace.every == 0) {
        look(picture, upright)
      } else if (outlined) {
        val start = SystemClock.elapsedRealtimeNanos()
        square(picture, upright)
        drift.since(few())
        follows += ((SystemClock.elapsedRealtimeNanos() - start) / 1e6 - follows) / 10
      }
      val from = floats(picture.transformMatrix)
      small.forEach { it.setSize(maxOf(1, picture.width / SMALLER), maxOf(1, picture.height / SMALLER)) }
      shrink.run(small[0]) {
        texture("picture", 0, GLES11Ext.GL_TEXTURE_EXTERNAL_OES, picture.textureId)
        matrix("from", from)
      }
      for (reach in REACHES) {
        for ((source, across) in listOf(0 to true, 1 to false)) {
          blur.run(small[1 - source]) {
            texture("picture", 0, GLES20.GL_TEXTURE_2D, small[source].textureId)
            matrix("from", NOTHING)
            val (x, y) = if (across) reach / small[0].width to 0f else 0f to reach / small[0].height
            GLES20.glUniform2f(at("reach"), x, y)
          }
        }
      }
      into.setSize(picture.width, picture.height)
      join.run(into) {
        texture("picture", 0, GLES11Ext.GL_TEXTURE_EXTERNAL_OES, picture.textureId)
        texture("blurred", 1, GLES20.GL_TEXTURE_2D, small[0].textureId)
        texture("person", 2, GLES20.GL_TEXTURE_2D, outline)
        matrix("from", from)
        matrix("outline", floats(inverse))
        GLES20.glUniform1f(at("outlined"), if (outlined) 1f else 0f)
        GLES20.glUniform2f(at("drift"), drift.across, drift.down)
      }
      // Others read it in contexts of their own.
      GLES20.glFinish()
      GlUtil.checkNoGLES2Error("blur")
    }

    // As the finder is given it.
    private fun square(picture: VideoFrame.TextureBuffer, upright: Matrix) {
      looked.setSize(SIDE, SIDE)
      shrink.run(looked) {
        texture("picture", 0, GLES11Ext.GL_TEXTURE_EXTERNAL_OES, picture.textureId)
        matrix("from", floats(Matrix(picture.transformMatrix).apply { preConcat(upright) }))
      }
    }

    // The same, smaller.
    private fun few(): ByteBuffer {
      fewer.setSize(Drift.CELLS, Drift.CELLS)
      blur.run(fewer) {
        texture("picture", 0, GLES20.GL_TEXTURE_2D, looked.textureId)
        matrix("from", NOTHING)
        GLES20.glUniform2f(at("reach"), 0f, 0f)
      }
      few.rewind()
      GLES20.glReadPixels(0, 0, Drift.CELLS, Drift.CELLS, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, few)
      return few
    }

    private fun look(picture: VideoFrame.TextureBuffer, upright: Matrix) {
      val finds = person ?: return
      val start = SystemClock.elapsedRealtimeNanos()
      square(picture, upright)
      pixels.rewind()
      GLES20.glReadPixels(0, 0, SIDE, SIDE, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, pixels)
      GlUtil.checkNoGLES2Error("look")
      pixels.rewind()
      val found = try {
        finds.find(pixels)
      } catch (error: Throwable) {
        person = lost(error)
        finds.close()
        return
      }
      found.rewind()
      GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
      GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, outline)
      GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT, 1)
      GLES20.glTexImage2D(
        GLES20.GL_TEXTURE_2D, 0, GLES20.GL_LUMINANCE, SIDE, SIDE, 0, GLES20.GL_LUMINANCE, GLES20.GL_UNSIGNED_BYTE, found
      )
      GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT, 4)
      outlined = true
      pace.took((SystemClock.elapsedRealtimeNanos() - start) / 1e6)
      if (pace.every > 1) drift.found(few(), found)
      if (pace.looks % 300 == 1) {
        say("finding the person takes ${pace.typical.toInt()} ms, every ${pace.every} frames; following ${"%.1f".format(Locale.ROOT, follows)} ms")
      }
    }

    private fun back(one: GlTextureFrameBuffer) {
      if (!released) free.addLast(one) else one.release()
      if (released && --made == 0) yuv.release()
    }

    fun release() {
      released = true
      person?.close()
      listOf(shrink, blur, join).forEach { it.release() }
      (small + looked + fewer + free).forEach { it.release() }
      made -= free.size
      free.clear()
      GLES20.glDeleteTextures(1, intArrayOf(outline), 0)
      if (made == 0) yuv.release()
    }
  }

  /** One drawing over the whole of a picture. */
  private class Pass(what: String) {
    private val shader = GlShader(CORNERS, what)

    fun at(name: String) = shader.getUniformLocation(name)

    fun texture(name: String, unit: Int, kind: Int, id: Int) {
      GLES20.glActiveTexture(GLES20.GL_TEXTURE0 + unit)
      GLES20.glBindTexture(kind, id)
      GLES20.glUniform1i(at(name), unit)
    }

    fun matrix(name: String, value: FloatArray) = GLES20.glUniformMatrix4fv(at(name), 1, false, value, 0)

    fun run(into: GlTextureFrameBuffer, given: Pass.() -> Unit) {
      GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, into.frameBufferId)
      GLES20.glViewport(0, 0, into.width, into.height)
      shader.useProgram()
      given()
      shader.setVertexAttribArray("corner", 2, SQUARE)
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
    }

    fun release() = shader.release()
  }

  companion object {
    /** The finder looks at a square of this many pixels. */
    const val SIDE = 256
    private const val SMALLER = 4
    // How far apart the blur reads, one round after the other.
    private val REACHES = listOf(1f, 2f, 4f, 6f)
    // More frames than these are not under way at once.
    private const val AT_ONCE = 4
    // No camera is this slow, and changing cameras takes longer.
    private const val PAUSE_NS = 250_000_000L

    private val SQUARE = GlUtil.createFloatBuffer(floatArrayOf(0f, 0f, 1f, 0f, 0f, 1f, 1f, 1f))
    private val NOTHING = floats(Matrix())

    private fun floats(matrix: Matrix) = RendererCommon.convertMatrixFromAndroidGraphicsMatrix(matrix)

    /** From the finder's square, whose first row is the top of the upright picture, to the frame, and back. */
    private fun upright(rotation: Int): Pair<Matrix, Matrix> {
      val to = Matrix().apply {
        preTranslate(0.5f, 0.5f)
        preRotate(rotation.toFloat())
        preScale(1f, -1f)
        preTranslate(-0.5f, -0.5f)
      }
      return to to Matrix().also { to.invert(it) }
    }

    private const val CORNERS = """
      attribute vec2 corner;
      uniform mat4 from;
      uniform mat4 outline;
      varying vec2 place;
      varying vec2 there;
      varying vec2 outlinePlace;
      void main() {
        place = corner;
        there = (from * vec4(corner, 0.0, 1.0)).xy;
        outlinePlace = (outline * vec4(corner, 0.0, 1.0)).xy;
        gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
      }
    """

    private const val PICTURE = """#extension GL_OES_EGL_image_external : require
      precision mediump float;
      varying vec2 there;
      uniform samplerExternalOES picture;
      void main() {
        gl_FragColor = vec4(texture2D(picture, there).rgb, 1.0);
      }
    """

    // Nine points of a Gaussian, read in pairs between two pixels.
    private const val BLUR = """
      precision mediump float;
      varying vec2 there;
      uniform sampler2D picture;
      uniform vec2 reach;
      void main() {
        vec3 sum = texture2D(picture, there).rgb * 0.2270;
        sum += (texture2D(picture, there + reach * 1.3846).rgb + texture2D(picture, there - reach * 1.3846).rgb) * 0.3162;
        sum += (texture2D(picture, there + reach * 3.2308).rgb + texture2D(picture, there - reach * 3.2308).rgb) * 0.0703;
        gl_FragColor = vec4(sum, 1.0);
      }
    """

    private const val JOIN = """#extension GL_OES_EGL_image_external : require
      precision mediump float;
      varying vec2 place;
      varying vec2 there;
      varying vec2 outlinePlace;
      uniform samplerExternalOES picture;
      uniform sampler2D blurred;
      uniform sampler2D person;
      uniform float outlined;
      uniform vec2 drift;
      void main() {
        float inside = min(texture2D(person, outlinePlace).r, texture2D(person, outlinePlace - drift).r);
        float sharp = outlined * smoothstep(0.4, 0.7, inside);
        gl_FragColor = vec4(mix(texture2D(blurred, place).rgb, texture2D(picture, there).rgb, sharp), 1.0);
      }
    """
  }
}
