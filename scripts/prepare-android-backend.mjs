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
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

// What a push hands back once the backend is done with it: true when it is
// handled for good (as "N2 exports" in the lane contract define the
// outcomes), false when it should be handed over again. Called exactly
// once, on any thread.
fun interface PushDone {
  fun done(handled: Boolean)
}

// Calls the PushDone it wraps once, whatever calls it how often.
private class OncePushDone(private val inner: PushDone) : PushDone {
  private val called = AtomicBoolean(false)

  override fun done(handled: Boolean) {
    if (called.compareAndSet(false, true)) inner.done(handled)
  }
}

// The one way into the app's backend from Kotlin. A push service, a
// receiver or a worker calls these with or without an activity. Each first
// makes sure the backend runs in this process: when no activity started it,
// it starts without a window, its accounts' sync paused, and the activity
// that opens later uses that same backend. Each returns at once; the work
// runs on the backend's own threads. Any thread may call them.
object DiracBackend {
  private const val TAG = "DiracBackend"

  // How long a push may take when its caller does not say: the backend's
  // own budget (dirac_core::push::PUSH_BUDGET), within a 45 s handoff.
  const val PUSH_BUDGET_MS = 40_000L

  // The app's native library, which the activity loads as well.
  private const val LIBRARY = "dirac_lib"

  @Volatile private var loaded = false

  // Orders the token changes as they arrived here: a late write of an older
  // token never undoes a newer one, or its removal.
  private val tokens = AtomicLong(0)

  // The work under way that waits for session renewals itself
  // (\`workBegan\`).
  private val works = AtomicInteger(0)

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
  fun start(context: Context): Boolean = try {
    val app = context.applicationContext ?: context
    load() && nativeStart(app, app.dataDir.absolutePath)
  } catch (error: Throwable) {
    Log.e(TAG, "the backend did not start", error)
    false
  }

  // One push for one account: the tag of the account's pusher, the room
  // (null in a push that only carries the account's unread count), the
  // event (null when the push only says what was read), the unread count
  // (-1 when the push gave none; 0 clears the room's notifications, or the
  // account's when there is no room) and whether it came at high priority.
  // \`done\`, when given, hears exactly once how it went, false at once
  // when the push cannot even be handed over. \`budgetMs\` is how long the
  // push may take from this call, the backend's start included: past it the
  // push is false, to be handed over again.
  @JvmStatic
  @JvmOverloads
  fun push(
    context: Context,
    tag: String,
    roomId: String?,
    eventId: String?,
    unread: Int,
    highPriority: Boolean,
    done: PushDone? = null,
    budgetMs: Long = PUSH_BUDGET_MS
  ) {
    val once = done?.let { OncePushDone(it) }
    try {
      if (!start(context)) {
        once?.done(false)
        return
      }
      nativePush(tag, roomId, eventId, unread, highPriority, once, budgetMs)
    } catch (error: Throwable) {
      Log.e(TAG, "a push could not be handed to the backend", error)
      once?.done(false)
    }
  }

  // Alerts of the account \`tag\` that the push queue collapsed into one:
  // the backend announces what is still unread in \`rooms\` (a line
  // "count<TAB>room" for each, the room's \`count\` most recent alerts; none
  // for every room) by its own rules, as it does a push. \`done\` and
  // \`budgetMs\` as for \`push\`.
  @JvmStatic
  @JvmOverloads
  fun catchUp(
    context: Context,
    tag: String,
    rooms: String,
    done: PushDone? = null,
    budgetMs: Long = PUSH_BUDGET_MS
  ) {
    val once = done?.let { OncePushDone(it) }
    try {
      if (!start(context)) {
        once?.done(false)
        return
      }
      nativeCatchUp(tag, rooms, once, budgetMs)
    } catch (error: Throwable) {
      Log.e(TAG, "a catch-up could not be handed to the backend", error)
      once?.done(false)
    }
  }

  // Every push so far is handled: has the account \`tag\` sync for a
  // moment, at most \`budgetMs\`, so that what the pushes told of is there
  // when the app opens (Backend::sync_briefly_within). \`done\` hears true
  // once there is nothing more to do for it, also when nothing was or could
  // be done, and false when a newer push cut it short.
  @JvmStatic
  fun syncBriefly(context: Context, tag: String, done: PushDone, budgetMs: Long) {
    val once = OncePushDone(done)
    try {
      if (!start(context)) {
        once.done(true)
        return
      }
      nativeSyncBriefly(tag, once, budgetMs)
    } catch (error: Throwable) {
      Log.e(TAG, "a brief sync could not be handed to the backend", error)
      once.done(true)
    }
  }

  // Ends the brief syncs under way: the caller's time for them is over.
  @JvmStatic
  fun endBriefSyncs() {
    if (!loaded) return
    try {
      nativeEndBriefSyncs()
    } catch (error: Throwable) {
      Log.e(TAG, "the backend could not end its brief syncs", error)
    }
  }

  // This install's push token for \`platform\` ("fcm"), or null when the
  // platform took it back. Every signed-in account's pusher follows it.
  @JvmStatic
  fun setPushToken(context: Context, platform: String, token: String?) {
    val order = tokens.incrementAndGet()
    try {
      if (!start(context)) return
      nativeSetPushToken(platform, (context.applicationContext ?: context).packageName, token, order)
    } catch (error: Throwable) {
      Log.e(TAG, "the push token could not be handed to the backend", error)
    }
  }

  // Whether one of the app's activities is on screen (DiracApplication):
  // the accounts sync while one is, and for a short while after.
  @JvmStatic
  internal fun onScreen(on: Boolean) {
    try {
      if (load()) nativeOnScreen(on)
    } catch (error: Throwable) {
      Log.e(TAG, "the backend did not hear that the app is on screen or not", error)
    }
  }

  // The process is about to be ended from outside (Restart): a session
  // renewal under way is stored first, for at most \`budgetMs\`, and none
  // starts after it. One the homeserver carried out but this process never
  // stored would leave the session with tokens the homeserver refuses.
  @JvmStatic
  internal fun closeRenewals(budgetMs: Long) {
    try {
      if (load()) nativeCloseRenewals(budgetMs)
    } catch (error: Throwable) {
      Log.e(TAG, "the backend could not finish its session renewals", error)
    }
  }

  // Waits for the session renewals under way to be stored, for at most
  // \`budgetMs\`: \`done\` hears false if one still is under way then. Others
  // may start after it (\`closeRenewals\` lets none).
  @JvmStatic
  fun renewalsEnded(budgetMs: Long, done: PushDone) {
    val once = OncePushDone(done)
    try {
      if (loaded) nativeRenewalsEnded(once, budgetMs) else once.done(true)
    } catch (error: Throwable) {
      Log.e(TAG, "the backend could not say when its session renewals ended", error)
      once.done(true)
    }
  }

  // Work Android lets the app do off the screen begins, and Android neither
  // freezes nor ends the process during it. It waits for the renewals it set
  // off (\`renewalsEnded\`) before it ends.
  @JvmStatic
  fun workBegan() {
    works.incrementAndGet()
  }

  // It ended, or Android stopped it: a renewal it could not wait for is held
  // by a job of its own.
  @JvmStatic
  fun workEnded(context: Context) {
    if (works.decrementAndGet() > 0) return
    renewalsEnded(0) { ended -> if (!ended) renewalBegan(context) }
  }

  // A session renewal is under way with none of the app's activities on
  // screen. Called from Rust by this name, on any thread: Kotlin would add
  // the module's to that of an internal method.
  @JvmStatic
  fun renewalBegan(context: Context) {
    if (works.get() == 0) RenewalJob.hold(context)
  }

  // The system is short of memory (DiracApplication.onTrimMemory, at a level
  // of real pressure): lets go of the kept media bodies and of the timelines
  // no screen can be showing. Does nothing if the native library has not
  // been loaded yet.
  @JvmStatic
  internal fun trimMemory() {
    if (!loaded) return
    try {
      nativeTrimMemory()
    } catch (error: Throwable) {
      Log.e(TAG, "the backend could not trim its memory", error)
    }
  }

  @JvmStatic private external fun nativeStart(context: Context, dataDir: String): Boolean

  @JvmStatic private external fun nativeOnScreen(on: Boolean)

  @JvmStatic private external fun nativeCloseRenewals(budgetMs: Long)

  @JvmStatic private external fun nativeRenewalsEnded(done: PushDone, budgetMs: Long)

  @JvmStatic private external fun nativeTrimMemory()

  @JvmStatic private external fun nativePush(
    tag: String,
    roomId: String?,
    eventId: String?,
    unread: Int,
    highPriority: Boolean,
    done: PushDone?,
    budgetMs: Long
  )

  @JvmStatic private external fun nativeCatchUp(tag: String, rooms: String, done: PushDone?, budgetMs: Long)

  @JvmStatic private external fun nativeSyncBriefly(tag: String, done: PushDone?, budgetMs: Long)

  @JvmStatic private external fun nativeEndBriefSyncs()

  @JvmStatic private external fun nativeSetPushToken(platform: String, appId: String, token: String?, order: Long)
}
`;

/** The app's Application class, `chat.dirac.backend.DiracApplication`. */
export const DIRAC_APPLICATION = `package chat.dirac.backend

import android.app.Activity
import android.app.Application
import android.content.ComponentCallbacks2
import android.os.Bundle

// The app's process may outlive its window: Android starts it for a push
// without one, and keeps it when its activity is destroyed while something
// still runs in it. The backend hears whether an activity of the app is on
// screen from here, and an activity created in a process that has had one
// starts over in a new process (Restart).
class DiracApplication : Application() {
  override fun onCreate() {
    super.onCreate()
    registerActivityLifecycleCallbacks(Activities)
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    if (underPressure(level)) DiracBackend.trimMemory()
  }
}

// Real memory pressure only: critically low while the app runs, or its
// cached process well down the list the system ends processes from. Not
// TRIM_MEMORY_UI_HIDDEN (the app went out of sight) nor TRIM_MEMORY_BACKGROUND
// (its process became a cached one, soon after nearly every switch to another
// app): letting go then would open every room cold on return and download a
// paused video again. Android 14 and later deliver only those two, so there
// nothing is let go and the system ends the process when it needs the memory.
@Suppress("DEPRECATION")
internal fun underPressure(level: Int): Boolean =
  level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
    level >= ComponentCallbacks2.TRIM_MEMORY_MODERATE

private object Activities : Application.ActivityLifecycleCallbacks {
  private var created = 0
  private var resumed = 0

  // The app's own activity, whatever its package (chat.dirac, chat.dirac.dev).
  private fun ours(activity: Activity) = activity.javaClass.name.endsWith(".MainActivity")

  // Before the activity's own onCreate, so before anything of Tauri's runs
  // for it. Tauri gives its window, its page and its plugins to the first
  // activity of the process alone: a second one (the first was destroyed,
  // or is being replaced) would get no page, no shared file and no tapped
  // notification. It starts over in a new process instead, with its intent.
  // So does one Android recreates for a change of configuration the
  // manifest does not take itself (the font's size, say): wry would put a
  // new webview under the old window's name, which the old page's messages
  // could still reach.
  override fun onActivityPreCreated(activity: Activity, state: Bundle?) {
    if (!ours(activity)) return
    created += 1
    if (created > 1) Restart.over(activity)
  }

  override fun onActivityResumed(activity: Activity) {
    if (!ours(activity) || Restart.leaving) return
    resumed += 1
    if (resumed == 1) DiracBackend.onScreen(true)
  }

  override fun onActivityPaused(activity: Activity) {
    if (!ours(activity)) return
    resumed = (resumed - 1).coerceAtLeast(0)
    if (resumed == 0) DiracBackend.onScreen(false)
  }

  override fun onActivityCreated(activity: Activity, state: Bundle?) {}

  override fun onActivityStarted(activity: Activity) {}

  override fun onActivityStopped(activity: Activity) {}

  override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}

  override fun onActivityDestroyed(activity: Activity) {}
}
`;

/** The job that holds the process for a renewal, `chat.dirac.backend.RenewalJob`. */
export const RENEWAL_JOB = `package chat.dirac.backend

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.util.Log

// Once none of the app's windows is left, Android freezes the process after
// some ten seconds and may end it at any time. A session renewal the
// homeserver has carried out by then, whose answer was never stored, would
// sign the user out. While one is under way off the screen this job runs, for
// which Android does neither, and it ends once the renewal is stored.
class RenewalJob : JobService() {
  companion object {
    // Apart from WorkManager's jobs, which count up from 0.
    private const val ID = 2_000_000_001

    // As long as a renewal can take (RENEWAL_PATIENCE in the backend).
    private const val BUDGET_MS = 130_000L

    // Has Android run the job now. One that waits or runs already is
    // replaced, and waits for the same renewals.
    @Synchronized
    fun hold(context: Context) {
      val jobs = context.getSystemService(JobScheduler::class.java)
      val job = JobInfo.Builder(ID, ComponentName(context, RenewalJob::class.java))
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
          jobs.schedule(job.setExpedited(true).build()) == JobScheduler.RESULT_SUCCESS
        ) {
          return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) job.setExpedited(false)
        jobs.schedule(job.setOverrideDeadline(0).build())
      } catch (error: RuntimeException) {
        Log.e("DiracBackend", "a session renewal has no job to hold it", error)
      }
    }
  }

  override fun onStartJob(params: JobParameters): Boolean {
    DiracBackend.renewalsEnded(BUDGET_MS) { jobFinished(params, false) }
    return true
  }

  // Android's time for it is up. It is not run again: the process would be
  // another one by then, or the renewal over.
  override fun onStopJob(params: JobParameters): Boolean = false
}
`;

/** The activity that starts the app over, `chat.dirac.backend.Restart`. */
export const RESTART = `package chat.dirac.backend

import android.app.Activity
import android.app.ActivityManager
import android.app.TaskInfo
import android.content.ClipData
import android.content.ContentProviderClient
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import app.tauri.sharetarget.ShareTargetPlugin
import chat.dirac.appearance.Appearance
import chat.dirac.notifications.DiracNotifications
import java.io.File
import java.util.concurrent.FutureTask

// Starts the app over in a new process with the intent an activity of the
// old one was created for. It runs in a process of its own (":restart") and
// touches nothing of the app's data. Its window, in the app's theme, covers
// the screen from before the old process ends until the new one's start is
// shown: no frame goes without the app's colors. Once drawn, it waits for
// the old process to have stored any session renewal under way, ends it,
// waits for it to be gone so that the intent cannot land in it, starts the
// intent, and ends once the new start has covered it. What the intent
// grants (a shared file) passes through it. The page's Restart starts it
// as well (\`app\`).
//
// A tapped notification or a share can come at any moment of this. Before
// the old process ends it is handed on like the first intent, and the newest
// goes to the new process. Once the old one is gone Android itself starts the
// app for it, and Restart's own start must not take that away: it clears
// nothing, and the new process, which sees all of them, decides
// (\`accepts\`): what came to it directly wins over what Restart hands on.
// For that Restart ends the old activity first, or Android would keep it for
// the new process, with its old intent. It does so only while it is in front:
// Android keeps an opening for an activity that is covered until that one is
// in front again, and would drop it with the activity. One Android starts in
// the very milliseconds of that end is lost, and nobody learns of it: this
// window is told only afterwards that something covers it. What Android still
// starts in the old process as that one ends goes with it, and Restart starts
// it once more if it saw it in time, else the app without it.
//
// Android can drop that start with the old process, which it may still be
// letting go of. Restart is then in front again, and starts the intent once
// more. A start under way, however slow, has paused it from the first
// moment, as has whoever left it: neither is started over.
class Restart : ComponentActivity() {
  companion object {
    private const val NEXT = "chat.dirac.restart.NEXT"
    private const val PID = "chat.dirac.restart.PID"
    private const val READY = "chat.dirac.restart.READY"

    // Marks what Restart starts. A category and no extra: writing one would
    // unpack what another app put into a share.
    private const val HANDED = "chat.dirac.restart.HANDED"

    // How long the old process may take to store a session renewal under
    // way before it is ended: the renewal's own wait for the answer to the
    // send under way (once renewals are closed nothing more is sent), and
    // the store after it (RENEWAL_PATIENCE in the backend). The homeserver
    // may already have spent the refresh token the renewal carries.
    private const val RENEWAL_BUDGET_MS = 130_000L

    // How long this window waits before it holds the old process (\`hold\`).
    private const val HOLD_AFTER_MS = 2000L

    // How long the old activity may stay for this window to be in front,
    // and how long it may take to go.
    private const val FRONT_MS = 1000L
    private const val GONE_MS = 300L

    // How long the old process may take to hand on an opening it was given
    // after its activity was ended.
    private const val HANDING_MS = 1000L

    // How long after the end of the old process Android may let go of what
    // it had started in it.
    private const val DROPPED_MS = 400L

    // How often the intent is started at most, and how long this window is
    // in front after the first start before the next: twice as long after
    // each. After the last it finishes, which shows what lay under it.
    private const val STARTS = 4
    private const val AGAIN_MS = 1000L

    // Set once the process is being ended (\`over\`): an activity of the
    // app created in it after that does nothing and finishes (MainActivity).
    @Volatile
    var leaving = false
      private set

    // The last start of this window (\`again\`).
    private var asked: Intent? = null

    // Whether this process has an opening: a tapped notification or a share.
    private var opened = false

    // The windows of Restart there are, in its own process.
    private var windows = 0

    // Whether an activity that gave its intent to Restart stays until
    // Restart covers it. Android 10 and 11 take the picture they show for a
    // starting activity away with that activity: the screen was at times
    // black for a moment, or showed the launcher, until there was one for
    // Restart. Later ones do so whether it stays or not.
    val STAYS_UNTIL_COVERED = Build.VERSION.SDK_INT < Build.VERSION_CODES.S

    // Called in the old process before \`activity\` runs anything. The
    // activity is left with an empty intent and finishes at once, or once
    // Restart covers it (\`leaving\`); Restart carries its intent to the new
    // process. Another activity created meanwhile starts over the same way.
    fun over(activity: Activity) {
      val next = Intent(activity.intent)
        .setComponent(activity.componentName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
      // Nothing of the intent (a shared file, a tapped notification) reaches
      // this process: Tauri reads it in the activity's onCreate.
      activity.intent = Intent()
      leave(activity, next)
    }

    // The page's Restart, for a window whose way to the backend stopped
    // answering (the webview's looper let go of it, which only a new process
    // mends): the app starts anew. Called from the backend, on any thread.
    @JvmStatic
    fun app(context: Context) {
      val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
      leave(context, Intent.makeRestartActivityTask(launch.component ?: return))
    }

    // Whether MainActivity, on the main thread, is to do what \`intent\` says:
    // not what Restart hands on to a process that runs already, unless it is
    // an opening and none has come to the process yet.
    fun accepts(intent: Intent, created: Boolean): Boolean {
      val opens = opens(intent) && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
      if (!created && intent.hasCategory(HANDED) && (!opens || opened)) return false
      if (opens) opened = true
      return true
    }

    private fun opens(intent: Intent?) = intent?.action != null && intent.action != Intent.ACTION_MAIN

    // MainActivity is in front again in a process that is being ended: what
    // lay over both windows took Restart away, or kept it from coming.
    @Synchronized
    fun again(activity: Activity) {
      asked?.let { activity.startActivity(it) }
    }

    // Has Restart start \`next\` once this process is ended, or the opening
    // the page has not taken yet, if \`next\` is none. Its renewals are
    // closed on a thread of their own, which leaves a file for Restart once
    // they are, at once if none is under way, and ends the process itself if
    // Restart has not a few seconds later. Nothing waits on the main thread:
    // the process keeps answering Android (a push, a broadcast) until it is
    // ended.
    @Synchronized
    private fun leave(context: Context, plain: Intent) {
      val waiting = if (opens(plain)) null else DiracNotifications.handOver() ?: ShareTargetPlugin.handOver()
      val next = waiting?.setComponent(plain.component)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: plain
      val ready = File(context.cacheDir, "restart-ready-" + Process.myPid())
      val first = !leaving
      if (first) {
        leaving = true
        ready.delete()
        Thread {
          DiracBackend.closeRenewals(RENEWAL_BUDGET_MS)
          try {
            ready.createNewFile()
          } catch (_: Exception) {
          }
          SystemClock.sleep(4000)
          Process.killProcess(Process.myPid())
        }.start()
      }
      val restart = Intent(context, Restart::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
        .putExtra(NEXT, next)
        .putExtra(PID, Process.myPid())
        .putExtra(READY, ready.absolutePath)
      granting(next, restart)
      asked = Intent(restart)
      // An earlier restart can have left its window behind, under what covered
      // it when the app was opened from there. This one gets its own: Android
      // shows the app's colors over a new window until it has drawn, and an
      // old one was seen black.
      if (first) restart.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
      context.startActivity(restart)
    }

    // Gives \`to\` the read and write grants \`from\` carries, on the same
    // addresses: a grant follows the activity it went to, which goes.
    private fun granting(from: Intent, to: Intent) {
      val grants = from.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
      if (grants == 0) return
      val clip = from.clipData ?: from.data?.let { ClipData.newRawUri("", it) } ?: return
      to.clipData = clip
      to.addFlags(grants)
    }
  }

  private val looper = Handler(Looper.getMainLooper())
  private val again = Runnable { startAgain() }
  @Volatile
  private var front = false
  // The old process is gone, and whether its activity was ended before.
  private var gone = false
  private var cleared = false
  private var starts = 0
  private var waits = 0
  @Volatile
  private var closed = false

  override fun onCreate(state: Bundle?) {
    windows += 1
    // The window's background and system bars in the theme the app shows
    // (scripts/prepare-android-appearance.mjs), as MainActivity's.
    Appearance.start(this)
    super.onCreate(state)
    val view = window.decorView
    view.viewTreeObserver.addOnDrawListener(object : ViewTreeObserver.OnDrawListener {
      private var done = false

      override fun onDraw() {
        if (done) return
        done = true
        // After this frame is on screen, not while it is drawn.
        view.post { restart() }
      }
    })
  }

  // The old process was opened once more: the newest opening is the one.
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (opens(next(intent)) || !opens(next(this.intent))) setIntent(intent)
  }

  override fun onResume() {
    super.onResume()
    front = true
    // Left over under an app that has gone from the screen since.
    if ((starts > 0 || gone && cleared) && arrived()) finish()
    else if (gone && starts == 0) startNext()
    else awaitCover()
  }

  override fun onPause() {
    front = false
    looper.removeCallbacks(again)
    super.onPause()
  }

  // Covered by the new start, or left after it: over. Not while it waits:
  // what covers it then may be a question of Android's or a call, after which
  // it is still to start the app. Someone who went to the Home screen is left
  // there: this window does nothing unless it is in front. Only a start lost
  // before the screen went dark waits for it to be on again.
  override fun onStop() {
    super.onStop()
    if (starts > 0 && (screenOn() || arrived())) finish()
    else if (gone && cleared && arrived()) finish()
  }

  private fun screenOn() = getSystemService(PowerManager::class.java).isInteractive

  // Whether the app's process \`pid\` is there: signal 0 only asks. Not by
  // /proc, where Android hides an app that is not debuggable from its own
  // other processes as well.
  private fun alive(pid: Int) = try {
    Os.kill(pid, 0)
    true
  } catch (_: ErrnoException) {
    false
  }

  // Android freezes a process none of whose windows is left after some ten
  // seconds, and the answer to a renewal would never reach the old one. As
  // long as this window is in front and uses something of that process, the
  // provider of the app's files, it is not frozen.
  private fun hold() =
    contentResolver.acquireUnstableContentProviderClient(packageName + ".fileprovider")

  // Off the main thread, which keeps this window answering while it waits.
  private fun restart() {
    val old = intent.getIntExtra(PID, 0)
    val ready = intent.getStringExtra(READY)?.let { File(it) }
    Thread {
      var ended = false
      // What Android started in the old process as that one ended.
      var late: TaskInfo? = null
      if (old > 0) {
        // The old process first stores a session renewal under way
        // (\`over\`), unless it is gone already.
        val stored = SystemClock.uptimeMillis() + RENEWAL_BUDGET_MS + 1000
        val long = SystemClock.uptimeMillis() + HOLD_AFTER_MS
        var held: ContentProviderClient? = null
        while (ready != null && !ready.exists() && alive(old) &&
          SystemClock.uptimeMillis() < stored && !closed
        ) {
          if (held == null && SystemClock.uptimeMillis() > long) held = hold()
          SystemClock.sleep(20)
        }
        held?.close()
        // Another window waits for the same file, or for another process.
        if (closed) return@Thread
        ready?.delete()
        ended = endActivity(old)
        // The app is there again: Android has just given the old process an
        // opening, which that one hands on at once.
        val handing = SystemClock.uptimeMillis() + HANDING_MS
        while (ended && arrived() && alive(old) && SystemClock.uptimeMillis() < handing) SystemClock.sleep(5)
        Process.killProcess(old)
        // Gone, and known to be gone: an activity started while Android still
        // counts the old process would be given to it, and lost with it.
        val activities = getSystemService(ActivityManager::class.java)
        val until = SystemClock.uptimeMillis() + 5000
        while (SystemClock.uptimeMillis() < until &&
          (alive(old) || activities.runningAppProcesses.orEmpty().any { it.pid == old })
        ) {
          if (ended) app()?.let { late = it }
          SystemClock.sleep(10)
        }
        val dropped = SystemClock.uptimeMillis() + DROPPED_MS
        while (ended && SystemClock.uptimeMillis() < dropped) {
          late = app() ?: break
          SystemClock.sleep(10)
        }
        if (arrived()) late = null
      }
      runOnUiThread {
        if (closed) return@runOnUiThread
        val opening = late?.baseIntent
        if (late == null) oldIsGone(ended) else startDropped(opening)
      }
    }.start()
  }

  // Ends the app's activity with its task while its process is there still.
  // Says whether none is left then. Not on the main thread.
  private fun endActivity(old: Int): Boolean {
    val long = SystemClock.uptimeMillis() + FRONT_MS
    var ended = false
    while (!ended && alive(old)) {
      if (!arrived()) return true
      val now = SystemClock.uptimeMillis() >= long
      val end = FutureTask {
        // Something covers this window: maybe the app, for an opening.
        val end = now || front
        try {
          if (end) task()?.finishAndRemoveTask()
        } catch (_: IllegalArgumentException) {
          // It went by itself meanwhile.
        }
        end
      }
      runOnUiThread(end)
      ended = end.get()
      if (!ended) SystemClock.sleep(10)
    }
    val gone = SystemClock.uptimeMillis() + GONE_MS
    while (ended && arrived() && SystemClock.uptimeMillis() < gone) SystemClock.sleep(5)
    return ended
  }

  // Android had started the app in the old process as that one ended, and
  // dropped it with it: nothing starts the app any more but this window, in
  // front or not. A share's file cannot be read any more; the app comes back
  // without it.
  private fun startDropped(opening: Intent?) {
    gone = true
    cleared = true
    val grants = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    if (opening != null && opens(opening) && (opening.flags and grants) == 0) {
      intent.putExtra(NEXT, Intent(opening).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    startNext()
  }

  private fun oldIsGone(ended: Boolean) {
    gone = true
    cleared = ended
    // Android has started the app for an opening already. It gets the one
    // handed on as well, and decides.
    val there = cleared && arrived()
    if (front || there && opens(next(intent))) startNext() else if (there) finish()
    // Else something covers this window: once it is in front again.
  }

  @Suppress("DEPRECATION")
  private fun next(intent: Intent) = intent.getParcelableExtra<Intent>(NEXT)

  private fun startNext() {
    val next = next(intent)
    // Left with Back while it waited: the app does not come back by itself.
    if (next == null || isFinishing || isDestroyed) {
      finish()
      return
    }
    val start = Intent(next).addCategory(HANDED)
    // The old activity is still Android's to start again, with its old
    // intent: it goes with its task.
    if (cleared) start.flags = start.flags and Intent.FLAG_ACTIVITY_CLEAR_TASK.inv()
    else start.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
    // From 13 on the new window would slide in as this one slides out, and
    // Android's own background, in the system's theme, show between them.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      start.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION)
    }
    // It stays on screen until the new start's window covers it; then, no
    // longer seen, it finishes and its process ends.
    starts += 1
    startActivity(start)
    awaitCover()
  }

  // Once it has started the intent, for as long as it is in front.
  private fun awaitCover() {
    looper.removeCallbacks(again)
    if (starts > 0 && front) looper.postDelayed(again, AGAIN_MS shl waits)
  }

  private fun startAgain() {
    if (!front || isFinishing) return
    // Android can take longer than this wait to pause the window once the
    // screen goes off. Nothing starts behind a dark screen: it looks again,
    // here or once the window is resumed, until the screen is on.
    if (!screenOn()) {
      looper.postDelayed(again, AGAIN_MS)
      return
    }
    waits += 1
    // Side by side with other windows the app does not cover this one.
    if (arrived() || waits >= STARTS) finish() else startNext()
  }

  // Whether Android has the started activity. One it dropped has left at most
  // its task behind, which is empty.
  private fun arrived() = app() != null

  private fun app(): TaskInfo? = task()?.let { infoOf(it) }

  private fun task(): ActivityManager.AppTask? {
    val component = next(intent)?.component
    return getSystemService(ActivityManager::class.java).appTasks.find {
      val task = infoOf(it)
      task != null && task.numActivities > 0 && task.baseActivity == component
    }
  }

  private fun infoOf(task: ActivityManager.AppTask): TaskInfo? = try {
    task.taskInfo
  } catch (_: IllegalArgumentException) {
    // The task went meanwhile.
    null
  }

  override fun onDestroy() {
    super.onDestroy()
    closed = true
    windows -= 1
    // Not under a further window, which another restart has opened meanwhile.
    if (windows == 0) Process.killProcess(Process.myPid())
  }
}
`;

// R8 renames what only native code calls: PushDone.done is called from
// Rust by name, on whatever implements it.
export const DIRAC_BACKEND_RULES = `# DiracBackend (scripts/prepare-android-backend.mjs): Rust calls these by name.
-keep class chat.dirac.backend.DiracBackend { native <methods>; }
-keep class chat.dirac.backend.DiracBackend { *** renewalBegan(android.content.Context); }
-keep class chat.dirac.backend.Restart { public static void app(android.content.Context); }
-keep interface chat.dirac.backend.PushDone { *; }
-keepclassmembers class * implements chat.dirac.backend.PushDone { void done(boolean); }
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

const restartActivity = `        <activity android:name="chat.dirac.backend.Restart" android:process=":restart" android:exported="false" android:excludeFromRecents="true" android:launchMode="singleTask" android:taskAffinity="" />`;

const renewalJob = `        <service android:name="chat.dirac.backend.RenewalJob" android:exported="false" android:permission="android.permission.BIND_JOB_SERVICE" />`;

export function prepareAndroidBackend(genDir) {
  const dir = join(genDir, 'app/src/main/java/chat/dirac/backend');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'DiracBackend.kt'), DIRAC_BACKEND);
  writeFileSync(join(dir, 'StartReceiver.kt'), START_RECEIVER);
  writeFileSync(join(dir, 'DiracApplication.kt'), DIRAC_APPLICATION);
  writeFileSync(join(dir, 'Restart.kt'), RESTART);
  writeFileSync(join(dir, 'RenewalJob.kt'), RENEWAL_JOB);
  writeFileSync(join(genDir, 'app/proguard-dirac-backend.pro'), DIRAC_BACKEND_RULES);
  const manifestPath = join(genDir, 'app/src/main/AndroidManifest.xml');
  let manifest = readFileSync(manifestPath, 'utf8');
  if (!manifest.includes('</application>')) throw new Error('Android application element missing');
  for (const [name, entry] of [
    ['chat.dirac.backend.StartReceiver', startReceiver],
    ['chat.dirac.backend.Restart', restartActivity],
    ['chat.dirac.backend.RenewalJob', renewalJob],
  ]) {
    // An entry an earlier build of the project wrote is brought up to date.
    const before = manifest.match(new RegExp(`<(?:receiver|activity|service) android:name="${name.replaceAll('.', '\\.')}"[^>]*/>`))?.[0];
    manifest = before
      ? manifest.replace(before, entry.trim())
      : manifest.replace('</application>', `${entry}\n    </application>`);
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
