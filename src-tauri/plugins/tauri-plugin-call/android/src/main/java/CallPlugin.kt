package chat.dirac.calls

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
internal class CallArgs {
  lateinit var id: String
  lateinit var account: String
  lateinit var roomId: String
  lateinit var name: String
  var direct: Boolean = false
  var muted: Boolean = false
  var camera: Boolean = false
  var held: Boolean = false
  var since: Long? = null
}

@InvokeArg
internal class SetCallArgs {
  lateinit var call: CallArgs

  /** The request (`asked`) this is the page's answer to: the call is now as it says. */
  var answers: Long? = null
}

@InvokeArg
internal class EndCallArgs {
  lateinit var id: String
}

@InvokeArg
internal class ChooseOutputArgs {
  var id: Int = 0
}

/**
 * The page's side of an ongoing call.
 *
 * The page tells its call and every change of it (`set_call`) and its end
 * (`end_call`). It hears what the user asked for in the notification
 * (`asked`: `{request, call, what}`), does it, and answers with the call as it
 * is then (`set_call` with `answers`, or `end_call`). `outputs` says where the
 * sound can go, and is told again whenever that changes; there are none while
 * no service runs. A page that is gone has no call any more.
 */
@TauriPlugin
internal class CallPlugin(private val activity: Activity) : Plugin(activity), Calls.Page {
  private val handler = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var requests = 0L

  /** Hold or resume, until the page answers. */
  private var unanswered: JSObject? = null

  override fun load(webView: WebView) {
    super.load(webView)
    this.webView = webView
    Calls.ready(activity)
    Calls.page = this
  }

  @Command
  fun setCall(invoke: Invoke) {
    val args = invoke.parseArgs(SetCallArgs::class.java)
    val told = args.call
    val call = OngoingCall(
      told.id, told.account, told.roomId, told.name, told.direct, told.muted, told.camera, told.held,
      told.since,
    )
    handler.post {
      Calls.life.set(call)
      keepScreenOn(call.camera)
      // A page whose call has only just begun may not have listened yet.
      unanswered?.let {
        if (it.getLong("request") == args.answers) unanswered = null else trigger("asked", it)
      }
      invoke.resolve()
    }
  }

  @Command
  fun endCall(invoke: Invoke) {
    val id = invoke.parseArgs(EndCallArgs::class.java).id
    handler.post {
      end(id)
      invoke.resolve()
    }
  }

  @Command
  fun outputs(invoke: Invoke) {
    handler.post { invoke.resolve(outputs()) }
  }

  @Command
  fun chooseOutput(invoke: Invoke) {
    val id = invoke.parseArgs(ChooseOutputArgs::class.java).id
    handler.post {
      if (Calls.sound?.choose(id) == true) invoke.resolve(outputs())
      else invoke.reject("the sound could not go there")
    }
  }

  /** A page starts to load: whatever the one before had is over. From Rust. */
  @Command
  fun pageStarted(invoke: Invoke) {
    handler.post {
      end(null)
      invoke.resolve()
    }
  }

  override fun onResume(activity: AppCompatActivity) {
    Calls.life.cameToFront()
  }

  override fun onPause(activity: AppCompatActivity) {
    Calls.life.leftFront()
  }

  // The page went with its activity.
  override fun onDestroy(activity: AppCompatActivity) {
    end(null)
    if (Calls.page === this) Calls.page = null
  }

  override fun ask(ask: Calls.Ask) {
    val call = Calls.life.call ?: return
    requests += 1
    val asked = JSObject()
    asked.put("request", requests)
    asked.put("call", call.id)
    asked.put("what", ask.wire)
    if (ask == Calls.Ask.HOLD || ask == Calls.Ask.RESUME) unanswered = asked
    trigger("asked", asked)
    // A page that does not answer still has the microphone: it goes, and the
    // call with it.
    if (ask == Calls.Ask.END) {
      handler.postDelayed({ if (Calls.life.call?.id == call.id) webView?.reload() }, END_PATIENCE_MS)
    }
  }

  override fun outputsChanged() {
    trigger("outputs", outputs())
  }

  private fun end(id: String?) {
    Calls.life.end(id)
    if (Calls.life.call == null) {
      keepScreenOn(false)
      unanswered = null
    }
  }

  private fun keepScreenOn(on: Boolean) {
    val flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
    if (on) activity.window.addFlags(flag) else activity.window.clearFlags(flag)
  }

  private fun outputs(): JSObject {
    val list = JSArray()
    val sound = Calls.sound
    val current = sound?.current
    sound?.outputs?.forEach {
      val output = JSObject()
      output.put("id", it.id)
      output.put("kind", it.kind.wire)
      it.name?.let { name -> output.put("name", name) }
      output.put("current", it == current)
      list.put(output)
    }
    val result = JSObject()
    result.put("outputs", list)
    return result
  }

  private companion object {
    /** The page ends a call within 4 s, by timers that a hidden page runs once a second. */
    const val END_PATIENCE_MS = 10_000L
  }
}
