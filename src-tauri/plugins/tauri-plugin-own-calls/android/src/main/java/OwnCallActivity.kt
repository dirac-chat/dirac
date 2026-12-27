package chat.dirac.owncalls

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.track.RemoteVideoTrack

// The plain screen of the experiment: one picture, mute, hang up, and what
// happens in words. Started with the account (its Matrix ID) and the room:
//   am start -n chat.dirac.dev/chat.dirac.owncalls.OwnCallActivity \
//     --es account @user:server --es room '!room:server' [--ez signals true]
// and ended with --ez hangUp true. --es ask hold asks what `OwnCallService.ask` knows.
internal class OwnCallActivity : Activity() {
  private lateinit var frame: FrameLayout
  private lateinit var words: TextView
  private lateinit var mute: Button
  private var picture: TextureViewRenderer? = null
  private var shown: Pair<CallMedia.Picture, RemoteVideoTrack>? = null
  private var muted = false
  private val said = ArrayDeque<String>()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    frame = FrameLayout(this)
    words = TextView(this).apply { textSize = 11f }
    frame.addView(words)
    mute = Button(this).apply {
      text = "Mute"
      setOnClickListener {
        muted = !muted
        text = if (muted) "Unmute" else "Mute"
        OwnCallService.running?.ask(if (muted) "mute" else "unmute")
      }
    }
    val end = Button(this).apply {
      text = "Hang up"
      setOnClickListener { OwnCallService.running?.call?.hangUp() }
    }
    val buttons = LinearLayout(this).apply { addView(mute); addView(end) }
    val low = FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
    low.bottomMargin = 120
    frame.addView(buttons, low)
    setContentView(frame)
    OwnCallService.screen = this
    OwnCallService.running?.attach()
    begin()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    begin()
  }

  private fun begin() {
    if (intent.getBooleanExtra("hangUp", false)) {
      OwnCallService.running?.call?.hangUp() ?: finish()
      return
    }
    intent.getStringExtra("ask")?.let { OwnCallService.running?.ask(it) }
    if (intent.getStringExtra("room") == null || OwnCallService.running != null) return
    val needed = arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA)
      .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
    if (needed.isEmpty()) OwnCallService.start(this, intent) else requestPermissions(needed.toTypedArray(), 1)
  }

  override fun onRequestPermissionsResult(code: Int, asked: Array<String>, results: IntArray) {
    super.onRequestPermissionsResult(code, asked, results)
    if (results.isNotEmpty() && results.all { it == PackageManager.PERMISSION_GRANTED }) {
      OwnCallService.start(this, intent)
    } else {
      say("no microphone or camera")
    }
  }

  // Shows the picture of whoever sent the last one, or takes it away.
  fun show(from: CallMedia.Picture, track: RemoteVideoTrack?) {
    val now = shown
    if (track === now?.second || (track == null && now?.first != from)) return
    picture?.let { view ->
      now?.second?.removeRenderer(view)
      frame.removeView(view)
      view.release()
    }
    picture = null
    shown = null
    val room = OwnCallService.running?.call?.room ?: return
    if (track == null) return
    val view = TextureViewRenderer(this)
    room.initVideoRenderer(view)
    frame.addView(view, 0, FrameLayout.LayoutParams(-1, -1))
    track.addRenderer(view)
    picture = view
    shown = from to track
  }

  fun say(what: String) {
    said.addLast(what)
    while (said.size > 25) said.removeFirst()
    words.text = said.joinToString("\n")
  }

  override fun onDestroy() {
    if (OwnCallService.screen === this) OwnCallService.screen = null
    picture?.let { view ->
      shown?.second?.removeRenderer(view)
      view.release()
    }
    super.onDestroy()
  }
}
