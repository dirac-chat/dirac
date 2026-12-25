package chat.dirac.calls

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager

/** The process's one call: what the plugin is told by the page and the service acts on. Main thread only. */
@SuppressLint("StaticFieldLeak") // The application's context.
internal object Calls {
  /** What is asked of the page: by the user outside it, or for a phone call. */
  enum class Ask(val wire: String) {
    END("end"),
    MUTE("mute"),
    UNMUTE("unmute"),
    HOLD("hold"),
    RESUME("resume");

    val action get() = "chat.dirac.action.CALL_$name"
  }

  /** Who tells the page: the plugin. */
  interface Page {
    fun ask(ask: Ask)
    fun outputsChanged()
  }

  private var context: Context? = null
  var page: Page? = null
  var sound: CallSound? = null

  val life = CallLife(object : CallLife.Android {
    override fun microphoneAllowed() = has(Manifest.permission.RECORD_AUDIO)
    override fun cameraAllowed() = has(Manifest.permission.CAMERA)
    override fun launch() = context?.let(CallService::launch) ?: false
    override fun stop() {
      context?.let(CallService::stop)
    }
  })

  fun ready(app: Context) {
    context = app.applicationContext
  }

  fun ask(ask: Ask) {
    page?.ask(ask)
  }

  fun outputsChanged() {
    page?.outputsChanged()
  }

  private fun has(permission: String) =
    context?.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
}
