package chat.dirac.owncalls

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
internal class StartArgs {
  lateinit var call: String
  lateinit var account: String
  lateinit var roomId: String
  lateinit var begin: String
  var microphone: Boolean = false
  var camera: Boolean = false
  var sound: Boolean = true
  var held: Boolean = false
  var blur: Boolean = false
}

/** What a command asks of the call named `call`; what it does not name stays. */
@InvokeArg
internal class AskArgs {
  lateinit var call: String
  lateinit var what: String
  var on: Boolean = false
  var person: String = ""
  var volume: Double = 1.0
  var emoji: String = ""
  var name: String = ""
}

/**
 * The page's side of the call. The page names each call it starts, and what it
 * asks (`ask`) or hears carries that name: nothing of a call that is over
 * reaches the next. It hears `state` with all there is to show, each time
 * anything of it changes, `reaction`, and once `ended`.
 */
@TauriPlugin
internal class OwnCallPlugin(private val activity: Activity) : Plugin(activity) {
  private val handler = Handler(Looper.getMainLooper())
  private var pictures: CallPictures? = null
  private var call: OwnCall? = null
  private var name = ""

  override fun load(webView: WebView) {
    super.load(webView)
    pictures = CallPictures(webView).also { OwnCall.pictures = it }
  }

  @Command
  fun start(invoke: Invoke) {
    val args = invoke.parseArgs(StartArgs::class.java)
    handler.post {
      call?.close()
      name = args.call
      var one: OwnCall? = null
      val devices = CallDevices(false, false, args.sound, args.held) { one?.apply() }
      one = OwnCall(activity.applicationContext, devices, null, false, hears(args.call))
      one.blurs = args.blur
      if (args.microphone) one.choose(CallDevices.Device.MICROPHONE, true)
      if (args.camera) one.choose(CallDevices.Device.CAMERA, true)
      call = one
      one.start(args.account, args.roomId, args.begin)
      invoke.resolve()
    }
  }

  private fun hears(id: String) = object : OwnCall.Hears {
    private var told = ""

    private fun tell(event: String, data: JSObject) {
      data.put("call", id)
      trigger(event, data)
    }

    override fun changed() {
      val state = call?.takeIf { name == id }?.state()?.toString() ?: return
      if (state == told) return
      told = state
      tell("state", JSObject(state))
    }

    // Whose they are is not written down.
    override fun say(what: String) {
      Log.i("dirac", what.replace(NAME, "@…"))
    }

    override fun reaction(from: String, emoji: String) =
      tell("reaction", JSObject().apply { put("person", from); put("emoji", emoji) })

    override fun ended(why: String, code: String) {
      if (name == id) call = null
      tell("ended", JSObject().apply { put("message", why); put("code", code) })
    }
  }

  @Command
  fun ask(invoke: Invoke) {
    val args = invoke.parseArgs(AskArgs::class.java)
    handler.post {
      call?.takeIf { name == args.call }?.let { ask(it, args) }
      invoke.resolve()
    }
  }

  private fun ask(call: OwnCall, args: AskArgs) {
    when (args.what) {
      "microphone" -> call.choose(CallDevices.Device.MICROPHONE, args.on)
      "camera" -> call.choose(CallDevices.Device.CAMERA, args.on)
      "sound" -> call.devices.chooseSound(args.on)
      "hold" -> if (args.on) call.devices.hold() else call.devices.resume()
      "blur" -> call.blurs = args.on
      "flip" -> call.flip()
      "hear" -> call.hear(args.person, !args.on, args.volume)
      "hand" -> call.hand(args.on)
      "react" -> call.react(args.emoji, args.name)
      "hangUp" -> call.hangUp()
      "close" -> close()
    }
  }

  private companion object {
    val NAME = Regex("@\\S+")
  }

  private fun close() {
    call?.close()
    call = null
  }

  /** A page starts to load: the call of the one before is over, and it shows nothing. From Rust. */
  @Command
  fun pageStarted(invoke: Invoke) {
    handler.post {
      close()
      pictures?.clear()
      invoke.resolve()
    }
  }

  override fun onResume(activity: AppCompatActivity) {
    pictures?.away = false
  }

  override fun onStop(activity: AppCompatActivity) {
    pictures?.away = true
  }

  // The web view went with its activity, and the page's call with it.
  override fun onDestroy(activity: AppCompatActivity) {
    close()
    if (OwnCall.pictures === pictures) OwnCall.pictures = null
    pictures = null
  }
}
