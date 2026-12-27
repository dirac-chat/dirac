package chat.dirac.owncalls

import android.content.Context
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.tensorflow.lite.Interpreter

/**
 * MediaPipe's selfie model (`assets/selfie_segmenter.tflite`, Apache-2.0),
 * run by LiteRT on the processor. The model is in the app, and nothing is
 * fetched or sent.
 */
internal class SelfieFinder(context: Context) : PersonFinder {
  private val runs = Interpreter(
    context.assets.open("selfie_segmenter.tflite").use { it.readBytes() }.let { model ->
      ByteBuffer.allocateDirect(model.size).order(ByteOrder.nativeOrder()).put(model).apply { rewind() }
    },
    Interpreter.Options().setNumThreads(2)
  )
  private val count = Backdrop.SIDE * Backdrop.SIDE
  private val given = ByteBuffer.allocateDirect(count * 3 * 4).order(ByteOrder.nativeOrder())
  private val answered = ByteBuffer.allocateDirect(count * 4).order(ByteOrder.nativeOrder())
  private val outline = ByteBuffer.allocateDirect(count)
  private val colors = ByteArray(count * 4)
  private val floats = FloatArray(count * 3)
  private val sure = FloatArray(count)
  private val bytes = ByteArray(count)

  override fun find(picture: ByteBuffer): ByteBuffer {
    picture.get(colors)
    for (i in 0 until count) {
      for (color in 0..2) floats[i * 3 + color] = (colors[i * 4 + color].toInt() and 0xff) / 255f
    }
    given.asFloatBuffer().put(floats)
    given.rewind()
    answered.rewind()
    runs.run(given, answered)
    answered.rewind()
    answered.asFloatBuffer().get(sure)
    for (i in 0 until count) bytes[i] = (sure[i].coerceIn(0f, 1f) * 255).toInt().toByte()
    outline.rewind()
    outline.put(bytes)
    return outline
  }

  override fun close() = runs.close()
}
