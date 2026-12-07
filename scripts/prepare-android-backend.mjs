import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The backend in the app's process without a window
//
// Android starts the app's process for a push, a receiver or a worker as
// well as for the activity. Everything in Kotlin that needs the backend goes
// through one object, DiracBackend, which makes sure it runs in this process
// (started without a window when no activity started it) and carries the
// call into Rust (backend/host-tauri/src/android.rs). The whole of it is
// this module's, written over whatever an earlier version wrote.

/** The Kotlin entry object, `chat.dirac.backend.DiracBackend`. */
export const DIRAC_BACKEND = `package chat.dirac.backend

import android.content.Context
import android.util.Log

// What a push hands back once the backend has dealt with it: true when it
// was handled (shown, cleared or found to need nothing), false when it could
// not be (no backend in this process, no such account, a failure the log
// names). Called once, on one of the backend's threads.
fun interface PushDone {
  fun done(handled: Boolean)
}

// The one way into the app's backend from Kotlin. A push service, a
// receiver or a worker calls these with or without an activity. Each first
// makes sure the backend runs in this process: when no activity started it,
// it starts without a window, its accounts' sync paused, and the activity
// that opens later uses that same backend. Each returns at once; the work
// runs on the backend's own threads. Any thread may call them.
object DiracBackend {
  private const val TAG = "DiracBackend"

  // The app's native library, which the activity loads as well.
  private const val LIBRARY = "dirac_lib"

  @Volatile private var loaded = false

  private fun load(): Boolean {
    if (loaded) return true
    synchronized(this) {
      if (loaded) return true
      try {
        System.loadLibrary(LIBRARY)
        loaded = true
      } catch (error: UnsatisfiedLinkError) {
        Log.e(TAG, "the app's native library did not load", error)
      }
      return loaded
    }
  }

  // Makes sure the backend runs in this process. False when it cannot run
  // here; the log says why.
  @JvmStatic
  fun start(context: Context): Boolean {
    if (!load()) return false
    val app = context.applicationContext ?: context
    return nativeStart(app, app.dataDir.absolutePath)
  }

  // One push for one account: the tag of the account's pusher, the room
  // (null in a push that only carries the account's unread count), the
  // event (null when the push only says what was read), the unread count
  // (-1 when the push gave none; 0 clears the room's notifications, or the
  // account's when there is no room) and whether it came at high priority.
  // \`done\`, when given, hears once how it went.
  @JvmStatic
  @JvmOverloads
  fun push(
    context: Context,
    tag: String,
    roomId: String?,
    eventId: String?,
    unread: Int,
    highPriority: Boolean,
    done: PushDone? = null
  ) {
    if (!start(context)) {
      done?.done(false)
      return
    }
    nativePush(tag, roomId, eventId, unread, highPriority, done)
  }

  // This install's push token for \`platform\` ("fcm"), or null when the
  // platform took it back. Every signed-in account's pusher follows it.
  @JvmStatic
  fun setPushToken(context: Context, platform: String, token: String?) {
    if (!start(context)) return
    nativeSetPushToken(platform, (context.applicationContext ?: context).packageName, token)
  }

  // How many of the app's activities are alive, after one was created or
  // destroyed (DiracApplication). The process outlives its window, and an
  // activity created after that gets the window back.
  @JvmStatic
  internal fun activities(alive: Int, created: Boolean) {
    if (load()) nativeActivities(alive, created)
  }

  @JvmStatic private external fun nativeStart(context: Context, dataDir: String): Boolean

  @JvmStatic private external fun nativeActivities(alive: Int, created: Boolean)

  @JvmStatic private external fun nativePush(
    tag: String,
    roomId: String?,
    eventId: String?,
    unread: Int,
    highPriority: Boolean,
    done: PushDone?
  )

  @JvmStatic private external fun nativeSetPushToken(platform: String, appId: String, token: String?)
}
`;

/** The app's Application class, `chat.dirac.backend.DiracApplication`. */
export const DIRAC_APPLICATION = `package chat.dirac.backend

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView

// The app's process may outlive its activity: Android starts it for a push
// without one, and keeps it when the activity is destroyed while something
// still runs in it. The backend follows how many of the app's activities are
// alive, so that one created after the window was lost gets it back.
class DiracApplication : Application() {
  override fun onCreate() {
    super.onCreate()
    registerActivityLifecycleCallbacks(Activities)
  }
}

private object Activities : Application.ActivityLifecycleCallbacks {
  private var alive = 0

  // The app's own activity, whatever its package (chat.dirac, chat.dirac.dev).
  private fun ours(activity: Activity) = activity.javaClass.name.endsWith(".MainActivity")

  // After onCreate, when the activity is known to Rust.
  override fun onActivityPostCreated(activity: Activity, state: Bundle?) {
    if (!ours(activity)) return
    alive += 1
    DiracBackend.activities(alive, true)
  }

  // Once the activity's webview has been taken down: wry does that from a
  // message this thread handles before the next one posted here, and a
  // window opened before it would lose its page with it.
  override fun onActivityPostDestroyed(activity: Activity) {
    if (!ours(activity)) return
    // Its page goes with it: the webview would otherwise live on with the
    // page running in it, under the same name as the next window's.
    if (!activity.isChangingConfigurations) {
      webViews(activity.window?.decorView).forEach { view ->
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
      }
    }
    alive = (alive - 1).coerceAtLeast(0)
    main.post { DiracBackend.activities(alive, false) }
  }

  private val main = Handler(Looper.getMainLooper())

  private fun webViews(view: View?): List<WebView> = when (view) {
    is WebView -> listOf(view)
    is ViewGroup -> (0 until view.childCount).flatMap { webViews(view.getChildAt(it)) }
    else -> emptyList()
  }

  override fun onActivityDestroyed(activity: Activity) {}

  override fun onActivityCreated(activity: Activity, state: Bundle?) {}

  override fun onActivityStarted(activity: Activity) {}

  override fun onActivityResumed(activity: Activity) {}

  override fun onActivityPaused(activity: Activity) {}

  override fun onActivityStopped(activity: Activity) {}

  override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
}
`;

// R8 renames what only native code calls: PushDone.done is called from
// Rust by name.
export const DIRAC_BACKEND_RULES = `# DiracBackend (scripts/prepare-android-backend.mjs): Rust calls these by name.
-keep class chat.dirac.backend.DiracBackend { native <methods>; }
-keep interface chat.dirac.backend.PushDone { *; }
`;

/**
 * Starts the backend without a window when the shell asks: the Android
 * suite and the rig start the process this way, as a push would, without
 * Firebase. Only the shell and the system hold DUMP.
 */
export const START_RECEIVER = `package chat.dirac.backend

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// \`adb shell am broadcast -n <app>/chat.dirac.backend.StartReceiver\`
// starts the process and its backend without a window, as a push does.
class StartReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    resultCode = if (DiracBackend.start(context)) 1 else 0
  }
}
`;

const startReceiver = `        <receiver android:name="chat.dirac.backend.StartReceiver" android:exported="true" android:permission="android.permission.DUMP" />`;

export function prepareAndroidBackend(genDir) {
  const dir = join(genDir, 'app/src/main/java/chat/dirac/backend');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'DiracBackend.kt'), DIRAC_BACKEND);
  writeFileSync(join(dir, 'StartReceiver.kt'), START_RECEIVER);
  writeFileSync(join(dir, 'DiracApplication.kt'), DIRAC_APPLICATION);
  writeFileSync(join(genDir, 'app/proguard-dirac-backend.pro'), DIRAC_BACKEND_RULES);
  const manifestPath = join(genDir, 'app/src/main/AndroidManifest.xml');
  let manifest = readFileSync(manifestPath, 'utf8');
  if (!manifest.includes('chat.dirac.backend.StartReceiver')) {
    if (!manifest.includes('</application>')) throw new Error('Android application element missing');
    manifest = manifest.replace('</application>', `${startReceiver}\n    </application>`);
  }
  // The application class: the template names none, and another would be
  // replaced without anyone noticing.
  manifest = manifest.replace(/<application\b[^>]*>/, (tag) => {
    const named = tag.match(/\sandroid:name="([^"]*)"/);
    if (named && named[1] !== 'chat.dirac.backend.DiracApplication') {
      throw new Error(`The Android application is already ${named[1]}`);
    }
    return named ? tag : tag.replace('<application', '<application android:name="chat.dirac.backend.DiracApplication"');
  });
  writeFileSync(manifestPath, manifest);
}
