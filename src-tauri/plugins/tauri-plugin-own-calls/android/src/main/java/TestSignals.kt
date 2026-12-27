package chat.dirac.owncalls

import android.content.Context
import android.os.SystemClock
import io.livekit.android.audio.AudioProcessorInterface
import io.livekit.android.room.track.RemoteAudioTrack
import io.livekit.android.room.track.RemoteVideoTrack
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Timer
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.fixedRateTimer
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import livekit.org.webrtc.AudioTrackSink
import livekit.org.webrtc.CapturerObserver
import livekit.org.webrtc.JavaI420Buffer
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoCapturer
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.VideoSink
import org.json.JSONArray
import org.json.JSONObject

// What the test sends in place of the microphone and the camera, and what it
// recognizes of the others after decoding: a tone of each sender's own that
// beats five times a second (a steady one would be taken for noise), and a
// bright bar that wanders over a picture of the sender's own color.
internal class TestSignals {
  val voice: AudioProcessorInterface = object : AudioProcessorInterface {
    private var rate = 48000
    private var at = 0L

    override fun isEnabled() = true
    override fun getName() = "test tone"
    override fun initializeAudioProcessing(sampleRateHz: Int, numChannels: Int) {
      rate = sampleRateHz
    }
    override fun resetAudioProcessing(newRate: Int) {
      rate = newRate
    }

    override fun processAudio(numBands: Int, numFrames: Int, buffer: ByteBuffer) {
      val samples = buffer.order(ByteOrder.nativeOrder()).asFloatBuffer()
      for (i in 0 until minOf(numFrames, samples.capacity())) {
        val on = at * 10 / rate % 2 == 0L
        samples.put(i, if (on) (8000 * sin(2 * PI * OWN_TONE * at / rate)).toFloat() else 0f)
        at++
      }
    }
  }

  private class Heard {
    // By tone: when it was last heard, and the longest time without it since
    // it was first heard.
    val last = ConcurrentHashMap<Int, Long>()
    val gap = ConcurrentHashMap<Int, Long>()
  }

  private class Seen {
    @Volatile var frames = 0
    @Volatile var last = 0L
    @Volatile var moves = 0
    @Volatile var color = ""
  }

  private val heard = ConcurrentHashMap<String, Heard>()
  private val seen = ConcurrentHashMap<String, Seen>()

  fun listen(from: String, track: RemoteAudioTrack) {
    val into = heard.getOrPut(from) { Heard() }
    track.addSink(object : AudioTrackSink {
      private var block = FloatArray(0)
      private var filled = 0

      override fun onData(data: ByteBuffer, bits: Int, rate: Int, channels: Int, frames: Int, time: Long) {
        if (bits != 16) return
        // A twentieth of a second at a time.
        if (block.size != rate / 20) {
          block = FloatArray(rate / 20)
          filled = 0
        }
        val samples = data.order(ByteOrder.nativeOrder()).asShortBuffer()
        for (i in 0 until frames) {
          block[filled++] = samples.get(i * channels).toFloat()
          if (filled == block.size) {
            filled = 0
            tone(block, rate)?.let { found ->
              val now = SystemClock.elapsedRealtime()
              into.last.put(found, now)?.let { before ->
                into.gap[found] = maxOf(into.gap[found] ?: 0, now - before)
              }
            }
          }
        }
      }
    })
  }

  // The one of the tones that makes up most of the sound, if one does.
  private fun tone(block: FloatArray, rate: Int): Int? {
    val all = block.sumOf { (it * it).toDouble() }
    if (all / block.size < 100.0 * 100.0) return null
    return TONES.firstOrNull { tone ->
      var (re, im) = 0.0 to 0.0
      for (i in block.indices) {
        val angle = 2 * PI * tone * i / rate
        re += block[i] * cos(angle)
        im += block[i] * sin(angle)
      }
      2 * (re * re + im * im) / block.size > 0.5 * all
    }
  }

  fun watch(from: String, track: RemoteVideoTrack) {
    val into = seen.getOrPut(from) { Seen() }
    track.addRenderer(object : VideoSink {
      private var place = -1

      override fun onFrame(frame: VideoFrame) {
        into.frames++
        val picture = frame.buffer.toI420() ?: return
        try {
          // The brightest of sixteen columns, along a few lines.
          val sums = IntArray(COLUMNS)
          for (line in 1..3) {
            val row = picture.height * line / 4 * picture.strideY
            for (column in 0 until COLUMNS) {
              val x = picture.width * (2 * column + 1) / (2 * COLUMNS)
              sums[column] += picture.dataY.get(row + x).toInt() and 0xff
            }
          }
          val best = sums.indices.maxByOrNull { sums[it] } ?: return
          if (sums[best] - sums.average() > 3 * 40 && best != place) {
            if (place >= 0) {
              into.moves++
              into.last = SystemClock.elapsedRealtime()
            }
            place = best
          }
          val middle = picture.height / 4 * picture.strideU + picture.width / 4
          val u = picture.dataU.get(middle).toInt() and 0xff
          val v = picture.dataV.get(picture.height / 4 * picture.strideV + picture.width / 4).toInt() and 0xff
          if (maxOf(u, v) > 150) into.color = if (u > v) "blue" else "red"
          else if (maxOf(u, v) < 115) into.color = "green"
        } finally {
          picture.release()
        }
      }
    })
  }

  // How long ago each tone was heard and each picture moved, the longest gap
  // of each tone since the last report but one, as one line.
  fun report(): String {
    val now = SystemClock.elapsedRealtime()
    val all = JSONObject()
    for (from in heard.keys + seen.keys) {
      val tones = JSONArray()
      heard[from]?.let { sound ->
        for ((tone, at) in sound.last) {
          tones.put(JSONObject().put("tone", tone).put("ago", now - at).put("gap", sound.gap[tone] ?: 0))
        }
        sound.gap.clear()
      }
      val one = JSONObject().put("tones", tones)
      seen[from]?.let { sight ->
        one.put("frames", sight.frames).put("moves", sight.moves).put("color", sight.color)
        if (sight.last > 0) one.put("moved", now - sight.last)
      }
      all.put(from, one)
    }
    return JSONObject().put("t", now).put("from", all).toString()
  }

  companion object {
    // This device's, and those of the test's browsers (web/tests/own-call).
    const val OWN_TONE = 700
    val TONES = intArrayOf(OWN_TONE, 1100, 1700)
    const val COLUMNS = 16
  }
}

// The bar over blue.
internal class TestPattern : VideoCapturer {
  private var observer: CapturerObserver? = null
  private var timer: Timer? = null

  override fun initialize(helper: SurfaceTextureHelper?, context: Context?, observer: CapturerObserver?) {
    this.observer = observer
  }

  override fun startCapture(width: Int, height: Int, rate: Int) {
    if (timer != null) return
    observer?.onCapturerStarted(true)
    timer = fixedRateTimer("own-call-pattern", daemon = true, period = 1000L / RATE) {
      val now = SystemClock.elapsedRealtimeNanos()
      val picture = JavaI420Buffer.allocate(WIDTH, HEIGHT)
      // Once across in two seconds.
      val bar = (now / 1_000_000 % 2000 * WIDTH / 2000).toInt()
      val line = ByteArray(picture.strideY) { x -> if (x in bar until bar + WIDTH / 10) 230.toByte() else 50 }
      // Each plane is asked for once: every time gives a new buffer at its start.
      fun fill(plane: ByteBuffer, line: ByteArray, lines: Int) = repeat(lines) { plane.put(line) }
      fill(picture.dataY, line, HEIGHT)
      fill(picture.dataU, ByteArray(picture.strideU) { 200.toByte() }, HEIGHT / 2)
      fill(picture.dataV, ByteArray(picture.strideV) { 110 }, HEIGHT / 2)
      val frame = VideoFrame(picture, 0, now)
      observer?.onFrameCaptured(frame)
      frame.release()
    }
  }

  override fun stopCapture() {
    timer?.cancel()
    timer = null
    observer?.onCapturerStopped()
  }

  override fun changeCaptureFormat(width: Int, height: Int, rate: Int) {}
  override fun dispose() {
    timer?.cancel()
  }
  override fun isScreencast() = false

  companion object {
    const val WIDTH = 640
    const val HEIGHT = 360
    const val RATE = 15
  }
}
