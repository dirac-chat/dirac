package chat.dirac.owncalls

import android.graphics.Color
import android.graphics.Outline
import android.graphics.Rect
import android.graphics.SurfaceTexture
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoTrack
import kotlin.math.abs
import kotlin.math.roundToInt
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.VideoSink
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * The pictures of the call, under the page: the page's ground is open where
 * its tiles are, and says where that is each time it changes. The way there
 * is a message listener and not a command of Tauri's, since it is taken with
 * every frame while the call scrolls. Main thread only.
 *
 * The page tells `{stage: {x, y, w, h}, ground: "#rrggbb", tiles: [{id, x, y,
 * w, h, radius, whole}]}` in its own pixels, the tiles from the lowest up:
 * nothing is seen outside the stage, `whole` leaves nothing of a picture out.
 * `{tiles: []}` without a stage is the end. It hears `{live: [id]}`, the
 * tiles that have a picture now, and draws what it likes in the others.
 */
internal class CallPictures(private val web: WebView) {
  data class Tile(
    val id: String, val x: Int, val y: Int, val w: Int, val h: Int, val radius: Float, val whole: Boolean
  )

  /** Where the pictures come from: the call that runs. */
  interface Source {
    fun prepare(view: TextureViewRenderer)

    /** The track of the page's `id`. */
    fun track(id: String): VideoTrack?
    fun mirrored(id: String): Boolean

    /**
     * Whether a frame may wait for its view. One of this device's camera must
     * not: the camera gives no other until it is let go of, to nobody.
     */
    fun waits(id: String): Boolean

    /** What is seen, and how large: the rest need not be fetched. */
    fun seen(sizes: Map<String, Track.Dimensions>)
  }

  /**
   * The view always has the shape of the picture, and a tile of another shape
   * sees a part of it: so nothing is ever drawn for one shape and shown in
   * another, also when no more frames come. A frame of another shape than the
   * view's waits until the view has it, or is left out: the next one comes
   * soon from a camera, but not from a shared screen on which nothing moves.
   */
  private inner class Picture(
    val view: TextureViewRenderer, private val waits: Boolean, private val drawn: () -> Unit
  ) : VideoSink {
    var track: VideoTrack? = null
    var live = false
    var radius = 0f

    /** What is seen of the view. */
    var part = Rect()

    /** Width by height of the picture, upright. */
    var shape = 0 to 0
      private set

    // Under the lock, as frames come on a thread of their own.
    private var asked = 0 to 0
    private var fits = 0 to 0
    private var waiting: VideoFrame? = null
    private var over = false

    init {
      val own = view.surfaceTextureListener
      view.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
        override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
          own?.onSurfaceTextureAvailable(surface, width, height)
        }

        override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
          own?.onSurfaceTextureSizeChanged(surface, width, height)
        }

        override fun onSurfaceTextureDestroyed(surface: SurfaceTexture) = own?.onSurfaceTextureDestroyed(surface) ?: true

        // Said for another size too, before there is a frame. LiveKit says
        // that the first is drawn when it comes: until it is, this is black.
        override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {
          own?.onSurfaceTextureUpdated(surface)
          if (live || surface.timestamp == 0L) return
          live = true
          drawn()
        }
      }
      view.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> laidOut() }
    }

    override fun onFrame(frame: VideoFrame) {
      val now = frame.rotatedWidth to frame.rotatedHeight
      synchronized(this) {
        if (over) return
        if (!sameShape(now, fits)) {
          // Android lays nothing out while the app is off the screen.
          if (waits && !away) {
            frame.retain()
            waiting?.release()
            waiting = frame
          }
          if (asked != now) {
            asked = now
            view.post { reshape(now) }
          }
          return
        }
      }
      view.onFrame(frame)
    }

    private fun reshape(to: Pair<Int, Int>) {
      if (synchronized(this) { over || asked != to }) return
      shape = to
      tiles.firstOrNull { pictures[it.id] === this }?.let { put(this, it) }
      if (!view.isLayoutRequested) laidOut()
    }

    private fun laidOut() {
      if (view.width <= 0 || view.height <= 0 || shape.first <= 0) return
      synchronized(this) {
        fits = shape
        // One of still another shape has asked for its own.
        val frame = waiting?.takeIf { sameShape(it.rotatedWidth to it.rotatedHeight, fits) } ?: return
        // Under the lock, so that a newer one comes after it.
        view.onFrame(frame)
        letGo()
      }
    }

    /** Nothing waits any more. */
    fun letGo() = synchronized(this) {
      waiting?.release()
      waiting = null
    }

    fun end() = synchronized(this) {
      over = true
      letGo()
    }
  }

  private val layer = FrameLayout(web.context)
  private val pictures = HashMap<String, Picture>()
  private var tiles = emptyList<Tile>()
  private var ground: Int? = null
  private var page: JavaScriptReplyProxy? = null
  private var told = emptySet<String>()

  var source: Source? = null
    set(value) {
      if (field === value) return
      // The views draw with what the call before had.
      drop()
      field = value
      follow()
    }

  init {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.addWebMessageListener(web, NAME, ORIGINS) {
        _: WebView, message: WebMessageCompat, _: Uri, mainFrame: Boolean, reply: JavaScriptReplyProxy ->
        if (mainFrame) {
          page = reply
          try {
            place(JSONObject(message.data ?: ""))
          } catch (error: JSONException) {
            // Not ours: nothing moves.
          } catch (error: IllegalArgumentException) {
            // No color, or no number.
          }
        }
      }
    }
  }

  /** The app is not on the screen: nothing need be fetched, and what is shown stays. */
  @Volatile
  var away = false
    set(value) {
      if (field == value) return
      field = value
      if (value) pictures.values.forEach { it.letGo() }
      follow()
    }

  private fun place(told: JSONObject) {
    val stage = told.optJSONObject("stage") ?: return clear()
    val scale = web.resources.displayMetrics.density
    fun JSONObject.px(name: String) = getDouble(name) * scale
    // The edges are rounded and not the sizes, as the page does.
    fun JSONObject.rect() = Rect(
      px("x").roundToInt(), px("y").roundToInt(),
      (px("x") + px("w")).roundToInt(), (px("y") + px("h")).roundToInt()
    )
    val list = told.getJSONArray("tiles")
    tiles = List(list.length()) { n ->
      val tile = list.getJSONObject(n)
      val at = tile.rect()
      Tile(
        tile.getString("id"), at.left, at.top, at.width(), at.height(),
        (tile.optDouble("radius", 0.0) * scale).toFloat(), tile.optBoolean("whole")
      )
    }
    lie()
    layer.clipBounds = stage.rect()
    val color = Color.parseColor(told.getString("ground"))
    if (color != ground) {
      ground = color
      layer.setBackgroundColor(color)
      // The app leaves it so while `layer` lies under it (`Appearance`).
      web.setBackgroundColor(Color.TRANSPARENT)
    }
    follow()
  }

  /** Right under the web view, with the same room. */
  private fun lie() {
    if (layer.parent != null) return
    val parent = web.parent as? ViewGroup ?: return
    parent.addView(layer, parent.indexOfChild(web), FrameLayout.LayoutParams(-1, -1))
  }

  /** The tracks have changed, or the tiles. */
  fun follow() {
    val source = source ?: return
    val gone = pictures.keys - tiles.map { it.id }.toSet()
    gone.forEach(::remove)
    for ((order, tile) in tiles.withIndex()) {
      val track = source.track(tile.id)
      val had = pictures[tile.id]
      // One that lost its track keeps what it shows until the next comes: the
      // page covers it when the person has the camera off.
      if (track == null && had == null) continue
      val picture = had ?: add(tile.id, source)
      if (track != null && track !== picture.track) {
        picture.track?.removeRenderer(picture)
        picture.track = track
        track.addRenderer(picture)
      }
      picture.view.setMirror(source.mirrored(tile.id))
      put(picture, tile)
      picture.view.elevation = order.toFloat()
    }
    // Before the page has said where its tiles are, nothing is known.
    if (ground != null) source.seen(
      tiles.filter { !away && it.w > 0 && it.h > 0 && visible(it) }.associate { it.id to Track.Dimensions(it.w, it.h) }
    )
    tell()
  }

  private fun visible(tile: Tile): Boolean {
    val stage = layer.clipBounds ?: return true
    return stage.intersects(tile.x, tile.y, tile.x + tile.w, tile.y + tile.h)
  }

  private fun add(id: String, source: Source): Picture {
    val view = TextureViewRenderer(layer.context)
    val picture = Picture(view, source.waits(id), ::tell)
    pictures[id] = picture
    view.clipToOutline = true
    view.outlineProvider = object : ViewOutlineProvider() {
      override fun getOutline(view: View, outline: Outline) {
        outline.setRoundRect(picture.part, picture.radius)
        // No shadow for the order they lie in.
        outline.alpha = 0f
      }
    }
    source.prepare(view)
    layer.addView(view, FrameLayout.LayoutParams(1, 1))
    return picture
  }

  private fun put(picture: Picture, tile: Tile) {
    val view = picture.view
    val (w, h) = around(picture.shape, tile.w to tile.h, tile.whole)
    val room = view.layoutParams
    if (room.width != w || room.height != h) {
      room.width = w
      room.height = h
      view.layoutParams = room
    }
    val left = (w - tile.w) / 2
    val top = (h - tile.h) / 2
    val part = Rect(maxOf(0, left), maxOf(0, top), minOf(w, left + tile.w), minOf(h, top + tile.h))
    if (picture.part != part || picture.radius != tile.radius) {
      picture.part = part
      picture.radius = tile.radius
      view.invalidateOutline()
    }
    view.translationX = (tile.x - left).toFloat()
    view.translationY = (tile.y - top).toFloat()
  }

  private fun remove(id: String) {
    val picture = pictures.remove(id) ?: return
    picture.track?.removeRenderer(picture)
    picture.end()
    layer.removeView(picture.view)
    picture.view.release()
  }

  private fun drop() {
    pictures.keys.toList().forEach(::remove)
    tell()
  }

  private fun tell() {
    val live = pictures.filterValues { it.live }.keys.toSet()
    if (live == told) return
    told = live
    page?.postMessage(JSONObject().put("live", JSONArray(live)).toString())
  }

  /** The call's page is gone, or another one loads: the web view has its ground back. */
  fun clear() {
    tiles = emptyList()
    if (ground != null) source?.seen(emptyMap())
    drop()
    (layer.parent as? ViewGroup)?.removeView(layer)
    // The app's own, as it has the window in (`Appearance`).
    val behind = (web.rootView.background as? ColorDrawable)?.color ?: ground
    behind?.let(web::setBackgroundColor)
    ground = null
  }

  private companion object {
    const val NAME = "__diracCallPictures"
    // A test build's page is always the packaged one.
    val ORIGINS = setOf("http://tauri.localhost", "https://tauri.localhost")
  }
}

/** Flatter or slimmer than any camera: seen whole, or its view would be as long as its sender likes. */
private const val FLATTEST = 4.0

/** The size of a view with the picture's shape that fills `room`, or lies `whole` in it. */
internal fun around(shape: Pair<Int, Int>, room: Pair<Int, Int>, whole: Boolean): Pair<Int, Int> {
  val (wide, high) = shape
  if (minOf(wide, high, room.first, room.second) <= 0) return room
  val across = room.first.toDouble() / wide
  val down = room.second.toDouble() / high
  val odd = maxOf(wide, high) > minOf(wide, high) * FLATTEST
  val by = if (whole || odd) minOf(across, down) else maxOf(across, down)
  return maxOf(1, (wide * by).roundToInt()) to maxOf(1, (high * by).roundToInt())
}

/** The same shape at any size: a picture comes larger and smaller, and a pixel off. */
internal fun sameShape(a: Pair<Int, Int>, b: Pair<Int, Int>): Boolean {
  if (minOf(a.first, a.second, b.first, b.second) <= 0) return false
  val one = a.first.toDouble() / a.second
  val other = b.first.toDouble() / b.second
  return abs(one / other - 1) < 0.02
}
