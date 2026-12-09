package chat.dirac.notifications

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.util.Base64
import androidx.core.graphics.drawable.IconCompat
import kotlin.math.abs
import kotlin.math.max

internal object NotificationArtwork {
  private const val SIZE = 108
  private const val INSET = 18f
  private const val RADIUS = 18f
  private const val MAX_BYTES = 256 * 1024

  // The account colors from colors.css.ts, in colorMXID.js order.
  private val light = intArrayOf(0x2C6196, 0x962C96, 0x2C967C, 0x962C46, 0x96582C, 0x2C8D96, 0x462C96, 0x2C9646)
  private val dark = intArrayOf(0x8CB2D9, 0xD98CD9, 0x8CD9C6, 0xD98C9F, 0xD9AC8C, 0x8CD2D9, 0x9F8CD9, 0x8CD99F)

  fun initial(context: Context, account: String, name: String): IconCompat {
    val night = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
      Configuration.UI_MODE_NIGHT_YES
    val palette = if (night) dark else light
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    return icon {
      drawColor(palette[abs(account.hashCode().toLong()).rem(palette.size).toInt()] or Color.BLACK)
      paint.color = if (night) 0xFF1E1E1E.toInt() else Color.WHITE
      paint.textAlign = Paint.Align.CENTER
      paint.typeface = android.graphics.Typeface.DEFAULT_BOLD
      paint.textSize = 36f
      val initial = name.ifEmpty { "\uFFFD" }.let { it.substring(0, Character.charCount(it.codePointAt(0))) }
      drawText(initial, SIZE / 2f, (SIZE - paint.ascent() - paint.descent()) / 2, paint)
    }
  }

  fun picture(encoded: String): IconCompat? {
    if (encoded.isEmpty() || encoded.length > (MAX_BYTES + 2) / 3 * 4) return null
    val bytes = try {
      Base64.decode(encoded, Base64.NO_WRAP)
    } catch (error: IllegalArgumentException) {
      return null
    }
    if (bytes.size > MAX_BYTES) return null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth !in 1..8192 || bounds.outHeight !in 1..8192) return null
    val sample = Integer.highestOneBit(max(bounds.outWidth, bounds.outHeight) / SIZE).coerceAtLeast(1)
    val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size,
      BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
    return try {
      icon {
        val scale = (SIZE - 2 * INSET) / minOf(bitmap.width, bitmap.height)
        val width = bitmap.width * scale
        val height = bitmap.height * scale
        drawBitmap(bitmap, null, RectF(
          (SIZE - width) / 2, (SIZE - height) / 2, (SIZE + width) / 2, (SIZE + height) / 2,
        ), Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG))
      }
    } finally {
      bitmap.recycle()
    }
  }

  private fun icon(draw: Canvas.() -> Unit): IconCompat {
    // The visible 72 units are centered in Android's 108-unit adaptive layer.
    val bitmap = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
    Canvas(bitmap).apply {
      clipPath(Path().apply {
        addRoundRect(INSET, INSET, SIZE - INSET, SIZE - INSET, RADIUS, RADIUS, Path.Direction.CW)
      })
      draw()
    }
    return IconCompat.createWithAdaptiveBitmap(bitmap)
  }
}
