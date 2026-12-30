package app.tauri.sharetarget

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.WebView
import java.io.File
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

private const val TAG = "ShareTarget"

/** What the user is told of a file the sending app did not give. */
private const val NOT_GIVEN = "the other app didn’t provide the file"

/** What the user is told of a file not read while others still are. */
private const val STILL_READING = "earlier shared files are still being read"

@InvokeArg
class PingArgs {
    var value: String? = null
}

@InvokeArg
class CopyShareArgs {
    var id: String? = null
}

/**
 * Receives Android share intents (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`) and
 * makes them available to the webview.
 *
 * Two delivery paths, both funnelling into one drainable queue:
 *  - **Warm** (app already running): [onNewIntent] enqueues the share and fires
 *    a payload-less `share-available` nudge so the (already-listening) JS drains.
 *  - **Cold** (a share *launched* the app): the JS isn't listening yet and the
 *    in-memory queue/[load] timing is fragile, so we don't rely on it. Instead
 *    [popShareQueue] reads `activity.intent` — the launch intent, which persists
 *    for the activity's lifetime — exactly once, when JS first drains (i.e. once
 *    it has mounted and is ready). This is immune to load/webview timing, the
 *    lost nudge, and any boot-time activity re-creation.
 *
 * JS drains via the `popShareQueue` command, which is the single source of
 * truth, so there is no event/queue duplication to reconcile.
 *
 * The warm nudge is fire-and-forget and can get lost in the Kotlin → JNI →
 * webview chain, so [onResume] re-fires it while the queue is non-empty (the
 * JS side additionally drains on `visibilitychange` as its own fallback).
 *
 * The webview never sees a shared stream's `content://` URI. Each stream gets
 * an ID instead, and [copyShare] copies it, once, into the app's cache as
 * `shares/<id>`, where the backend takes it from and deletes it once read.
 * Copies left behind (a share nobody sent) go when the plugin next loads.
 *
 * Reading a share asks the sending app's provider for each stream's type and
 * name. That app may answer slowly, never, or with an exception, so shares
 * are read on one intake thread, in the order they came, with bounded
 * lookups ([Lookups]), and a share that cannot be read is dropped instead of
 * stopping the app.
 */
@TauriPlugin
class ShareTargetPlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        // The newest share the page has not asked for yet.
        @Volatile
        private var waiting: Intent? = null

        /**
         * That share, for the next process: this one is being ended, and its
         * page will not take it any more.
         */
        fun handOver(): Intent? = waiting.also { waiting = null }

        private fun isNewShare(intent: Intent): Boolean =
            (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) &&
                (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
    }

    private val shareQueue = mutableListOf<JSObject>()

    // The launch intent (cold start) is consumed once, lazily, on the first
    // drain. A warm onNewIntent supersedes it and also flips this true. Read
    // and written under intentLock, which also orders the intake's work.
    private var launchIntentConsumed = false
    private val intentLock = Any()

    private val limits = CopyLimits()

    // The streams of the newest share handed to the webview and not copied
    // yet, by ID.
    private val streams = ShareStreams<Uri>(limits.maxBytes)

    // Shares are read here, one at a time and in the order they came, so a
    // slow provider never holds up the main thread and an older share never
    // lands after a newer one.
    private val intake = Executors.newSingleThreadExecutor()
    private val lookups = Lookups(budgetMs = 5_000)
    // Each copy runs on a worker of its own, so that a provider that never
    // answers holds up that copy only; the page asks for one copy at a time,
    // and the watchdog ends the ones past their deadline.
    private val copier = Workers(4, "share-copy")
    private val watchdog = Executors.newSingleThreadScheduledExecutor()
    private val opener = Lookups(budgetMs = limits.deadlineMs, workers = Workers(4, "share-open"))

    private val sharesDir: File
        get() = File(activity.cacheDir, "shares")

    override fun load(webView: WebView) {
        super.load(webView)
        // Nothing copied before this run can still be on its way to the
        // backend, but for what a restart named as still waiting.
        val leftovers = sharesDir
        val kept = File(activity.cacheDir, "shares-kept")
        val loadedAt = System.currentTimeMillis()
        Thread { ShareCopy.dropLeftovers(leftovers, kept, loadedAt) }.start()
        waiting = activity.intent?.takeIf(::isNewShare)
        // Diagnostic only — the launch intent is consumed lazily in
        // popShareQueue, not here (JS may not be ready at load time).
        Log.i(TAG, "load: launch action=${activity.intent?.action}")
    }

    /** Warm path: app already running, a new share is delivered. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val receivedAt = System.currentTimeMillis()
        synchronized(intentLock) {
            // A new intent supersedes the launch intent for cold-start purposes.
            launchIntentConsumed = true
            activity.intent = intent
            if (isNewShare(intent)) waiting = intent
            intake.execute {
                if (enqueueShareIntent(intent, receivedAt)) {
                    trigger("share-available", JSObject())
                }
            }
        }
    }

    /**
     * Warm-path safety net: a share always foregrounds the activity, so if the
     * queue still holds anything by the time we resume, re-fire the nudge. A
     * single [onNewIntent] trigger can get lost between Kotlin and the webview
     * (e.g. fired while the renderer was paused/frozen in the background).
     */
    override fun onResume() {
        super.onResume()
        val pending = synchronized(shareQueue) { shareQueue.isNotEmpty() }
        if (pending) {
            Log.i(TAG, "onResume: queue non-empty, re-firing share-available")
            trigger("share-available", JSObject())
        }
    }

    /**
     * Drain the queue: returns everything received since the last call,
     * once the intake has read every share that came before the call.
     */
    @Command
    fun popShareQueue(invoke: Invoke) {
        var launchShare: Intent? = null
        val receivedAt = System.currentTimeMillis()
        synchronized(intentLock) {
            // Everything that has come is on its way to the page with this.
            waiting = null
            // Cold start: pull the launch intent in exactly once, now that JS is
            // ready to receive it.
            if (!launchIntentConsumed) {
                launchIntentConsumed = true
                val launch = activity.intent
                val action = launch?.action
                // Skip relaunches from recents: Android re-delivers the
                // original launch intent there, which would ghost-repeat an
                // old share after the process was restarted from history.
                val fromHistory =
                    launch != null && (launch.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
                if (
                    launch != null &&
                    !fromHistory &&
                    (action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE)
                ) {
                    launchShare = launch
                }
                // Neutralize the sticky launch intent: nothing in this process
                // may ever re-read (and re-deliver) a consumed share.
                if (launch != null && !fromHistory) {
                    activity.intent = Intent(Intent.ACTION_MAIN)
                }
            }
            val launched = launchShare
            intake.execute {
                if (launched != null) enqueueShareIntent(launched, receivedAt)
                val shares = JSArray()
                synchronized(shareQueue) {
                    shareQueue.forEach { shares.put(it) }
                    shareQueue.clear()
                }
                Log.i(TAG, "popShareQueue: returning ${shares.length()} share(s)")
                val ret = JSObject()
                ret.put("shares", shares)
                invoke.resolve(ret)
            }
        }
    }

    /**
     * Copy a shared stream into `shares/<id>` in the app's cache, off the
     * main thread, on a worker of its own, and answer with its size. A stream is
     * copied once; its ID is forgotten as the copy starts. The copy is
     * bounded ([CopyLimits]): a share's streams past its size limit together,
     * too little free space, a deadline passed or a newer share ends it, and
     * nothing of it stays. The deadline counts from this call; an open that
     * hangs is given up on, and a read that hangs is ended by closing the
     * stream.
     */
    @Command
    fun copyShare(invoke: Invoke) {
        val id = invoke.parseArgs(CopyShareArgs::class.java).id
        val claim = id?.let { streams.take(it) }
        if (id == null || claim == null) {
            invoke.reject("no shared file by that ID")
            return
        }
        val resolver = activity.applicationContext.contentResolver
        val dir = sharesDir
        val stopped = AtomicBoolean(false)
        val input = AtomicReference<InputStream?>(null)
        val deadline = watchdog.schedule({
            stopped.set(true)
            try {
                input.get()?.close()
            } catch (_: Exception) {
            }
        }, limits.deadlineMs, TimeUnit.MILLISECONDS)
        val started = copier.start {
            try {
                if (stopped.get()) throw CopyRefused(ShareCopy.TOO_SLOW)
                val allowed = streams.allowance(claim) ?: throw CopyRefused(ShareCopy.REPLACED)
                dir.mkdirs()
                ShareCopy.tidy(dir, System.currentTimeMillis(), limits)
                val opened = opener.session().call { resolver.openInputStream(claim.stream) }
                    ?: throw CopyRefused(NOT_GIVEN)
                input.set(opened)
                if (stopped.get()) opened.close()
                val size = opened.use { from ->
                    ShareCopy.copy(from, File(dir, id), limits, { stopped.get() }, { dir.usableSpace }, allowed) {
                        streams.allowance(claim) == null
                    }
                }
                // What the copies weigh together stays within the limit
                // once this one is made too; older shares' copies go first.
                ShareCopy.tidy(dir, System.currentTimeMillis(), limits)
                streams.spend(claim, size)
                val ret = JSObject()
                ret.put("size", size)
                Log.i(TAG, "copyShare: copied $id ($size bytes)")
                invoke.resolve(ret)
            } catch (e: Exception) {
                File(dir, "$id.part").delete()
                File(dir, id).delete()
                // The user is told why in words of the app's; what the
                // sending app's provider threw goes to the log alone.
                val why = if (e is CopyRefused) e.message ?: NOT_GIVEN else NOT_GIVEN
                Log.w(TAG, "copyShare: refused $id: $why (${e.message})")
                invoke.reject(why)
            } finally {
                deadline.cancel(false)
            }
        }
        if (!started) {
            deadline.cancel(false)
            Log.w(TAG, "copyShare: refused $id: $STILL_READING")
            invoke.reject(STILL_READING)
        }
    }

    @Command
    fun ping(invoke: Invoke) {
        val args = invoke.parseArgs(PingArgs::class.java)
        val ret = JSObject()
        ret.put("value", args.value ?: "default value :(")
        invoke.resolve(ret)
    }

    /**
     * Build a payload from a share intent and enqueue it, on the intake.
     * Returns true if it was a share (and thus enqueued). A share that cannot
     * be read, such as one whose extras do not unpack, is dropped.
     */
    private fun enqueueShareIntent(intent: Intent, receivedAt: Long): Boolean =
        try {
            readShare(intent, receivedAt)
        } catch (e: Exception) {
            Log.w(TAG, "enqueue share: dropped a share that could not be read: ${e.message}")
            false
        }

    private fun readShare(intent: Intent, receivedAt: Long): Boolean {
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return false

        val payload = JSObject()
        payload.put("contentType", intent.type)
        // Enqueue time, so the JS side can expire stale/abandoned shares
        // instead of resurfacing them under a later share gesture.
        payload.put("receivedAt", receivedAt)

        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
        if (!text.isNullOrEmpty()) {
            payload.put("text", text)
        }

        val items = JSArray()
        val context = activity.applicationContext
        val own = ownAuthorities(context)
        val (readable, notRead) = ShareCheck.sort(extractStreamUris(intent)) { mayRead(context, own, it) }
        val session = lookups.session()
        val ids = LinkedHashMap<String, Uri>()
        for (uri in readable) {
            val id = UUID.randomUUID().toString()
            ids[id] = uri
            items.put(uriToItem(context, id, uri, session))
        }
        payload.put("items", items)
        // The page names each to the user, with the reason. The app's own
        // provider is not asked for a name.
        val refused = JSArray()
        for (uri in notRead) {
            val item = JSObject()
            item.put("name", uri.lastPathSegment ?: uri.scheme ?: "a file")
            item.put("reason", ShareCheck.NOT_ANOTHER_APPS)
            refused.put(item)
        }
        payload.put("refused", refused)

        Log.i(TAG, "enqueue share: action=$action items=${items.length()} refused=${notRead.size} hasText=${text != null}")
        if (items.length() == 0 && text.isNullOrEmpty() && notRead.isEmpty()) return false

        streams.replace(ids)
        synchronized(shareQueue) { shareQueue.add(payload) }
        return true
    }

    @Suppress("DEPRECATION")
    private fun extractStreamUris(intent: Intent): List<Uri> {
        return when (intent.action) {
            Intent.ACTION_SEND -> {
                val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
                }
                if (uri != null) listOf(uri) else emptyList()
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val uris = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
                }
                uris ?: emptyList()
            }
            else -> emptyList()
        }
    }

    /**
     * Whether a shared stream is another app's content; see [ShareCheck].
     * [own] is null when the app's own providers could not be listed: then
     * nothing is read. A provider whose owner cannot be told counts as the
     * app's own.
     */
    private fun mayRead(context: Context, own: Set<String>?, uri: Uri): Boolean {
        if (own == null) return false
        return ShareCheck.mayRead(uri.scheme, uri.authority, own, context.packageName) { name ->
            try {
                context.packageManager.resolveContentProvider(name, 0)?.packageName
            } catch (e: Exception) {
                context.packageName
            }
        }
    }

    private fun ownAuthorities(context: Context): Set<String>? = try {
        listOwnAuthorities(context)
    } catch (e: Exception) {
        Log.w(TAG, "could not list the app's own providers: ${e.message}")
        null
    }

    private fun listOwnAuthorities(context: Context): Set<String> {
        val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageInfo(
                context.packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_PROVIDERS.toLong())
            )
        } else {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PROVIDERS)
        }
        return info.providers.orEmpty()
            .flatMap { it.authority?.split(';').orEmpty() }
            .toSet()
    }

    private fun uriToItem(context: Context, id: String, uri: Uri, session: Lookups.Session): JSObject {
        val item = JSObject()
        item.put("id", id)
        item.put("mime", session.call { context.contentResolver.getType(uri) })
        item.put("name", session.call { getNameFromUri(context, uri) } ?: uri.lastPathSegment)
        return item
    }

    private fun getNameFromUri(context: Context, uri: Uri): String? {
        var displayName: String? = null
        if (uri.scheme == "content") {
            val projection = arrayOf(OpenableColumns.DISPLAY_NAME)
            context.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val columnIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (columnIdx >= 0) displayName = cursor.getString(columnIdx)
                }
            }
        }
        if (displayName.isNullOrEmpty()) {
            displayName = uri.lastPathSegment
        }
        return displayName
    }
}
