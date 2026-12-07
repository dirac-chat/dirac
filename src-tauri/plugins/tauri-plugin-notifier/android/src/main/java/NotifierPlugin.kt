package chat.dirac.notifications

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.webkit.WebView
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject

private const val PERMISSION = "postNotification"

/**
 * What the page asks of Dirac's notifications on Android: the permission
 * (Android 13 and later), the state Settings shows, the system's notification
 * settings, and the notification the user tapped.
 *
 * A tap sends the activity an intent ([DiracNotifications.ACTION_OPEN]). The
 * plugin keeps it until the page takes it with `take_tap`, and fires `tap`
 * so a page that is listening takes it at once. A tap that launched the
 * activity is read when the plugin loads, before the page can ask, and kept
 * however long the page takes to load.
 */
@TauriPlugin(
  permissions = [
    Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = PERMISSION)
  ]
)
class NotifierPlugin(private val activity: Activity) : Plugin(activity) {
  private val lock = Any()
  private var pending: JSObject? = null

  override fun load(webView: WebView) {
    super.load(webView)
    DiracNotifications.ensureChannels(activity.applicationContext)
    // A tap that launched the activity. Android hands a task opened again
    // from Recents its first intent once more, which is no tap.
    val launch = activity.intent
    if (launch != null && (launch.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0 && keep(launch)) {
      activity.intent = Intent(Intent.ACTION_MAIN)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (keep(intent)) trigger("tap", JSObject())
  }

  // The nudge can be lost on its way to a page that was frozen in the
  // background: a tap always brings the activity forward, so it comes again.
  override fun onResume() {
    super.onResume()
    if (synchronized(lock) { pending != null }) trigger("tap", JSObject())
  }

  private fun keep(intent: Intent): Boolean {
    if (intent.action != DiracNotifications.ACTION_OPEN) return false
    val account = intent.getStringExtra(DiracNotifications.EXTRA_ACCOUNT) ?: return false
    val tap = JSObject()
    tap.put("account", account)
    tap.put("opens", intent.getStringExtra(DiracNotifications.EXTRA_OPENS) ?: "room")
    intent.getStringExtra(DiracNotifications.EXTRA_ROOM_ID)?.let { tap.put("roomId", it) }
    intent.getStringExtra(DiracNotifications.EXTRA_EVENT_ID)?.let { tap.put("eventId", it) }
    synchronized(lock) { pending = tap }
    return true
  }

  /** The notification the user tapped last, once. */
  @Command
  fun takeTap(invoke: Invoke) {
    val tap = synchronized(lock) { pending.also { pending = null } }
    val result = JSObject()
    if (tap != null) result.put("tap", tap)
    invoke.resolve(result)
  }

  /** What Settings shows: the permission, whether Android shows Dirac's notifications, channels turned off. */
  @Command
  fun state(invoke: Invoke) {
    val state = JSONObject(DiracNotifications.state(activity.applicationContext))
    val result = JSObject()
    result.put("permission", permission())
    result.put("enabled", state.optBoolean("enabled"))
    val blocked = JSArray()
    state.optJSONArray("blocked")?.let { for (i in 0 until it.length()) blocked.put(it.getString(i)) }
    result.put("blocked", blocked)
    invoke.resolve(result)
  }

  /** Asks the user to let the app notify, where Android asks. */
  @Command
  fun requestPermission(invoke: Invoke) {
    if (permission() == "granted") {
      answer(invoke)
      return
    }
    requestPermissionForAlias(PERMISSION, invoke, "permissionAnswered")
  }

  @PermissionCallback
  private fun permissionAnswered(invoke: Invoke) = answer(invoke)

  private fun answer(invoke: Invoke) {
    val result = JSObject()
    result.put("permission", permission())
    invoke.resolve(result)
  }

  /** `granted`, `denied`, `prompt` or `prompt-with-rationale`. */
  private fun permission(): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "granted"
    if (DiracNotifications.granted(activity.applicationContext)) return "granted"
    return (getPermissionState(PERMISSION) ?: PermissionState.PROMPT).toString()
  }

  /** Opens the system's settings for Dirac's notifications. */
  @Command
  fun openSettings(invoke: Invoke) {
    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
    activity.startActivity(intent)
    invoke.resolve()
  }
}
