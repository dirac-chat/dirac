package app.tauri.connectivity

import android.app.Activity
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

// Network state is user-observable metadata, so it must not leak into logcat on
// release builds. app.tauri.Logger is the idiomatic gate here: every level is
// a no-op unless BuildConfig.DEBUG.
private val TAG = Logger.tags("Connectivity")

/** Plugin event name. JS listens via `addPluginListener('connectivity', …)`. */
private const val EVENT_METERED_CHANGED = "metered-changed"

/**
 * Reports whether the device's current *default* network is metered, and pushes
 * a `metered-changed` event (`{ metered: Boolean }`) whenever that flips.
 *
 * Design notes:
 *
 *  - **One source of truth: [currentMetered]**, which reads
 *    `NET_CAPABILITY_NOT_METERED` off `ConnectivityManager.activeNetwork` (with
 *    `isActiveNetworkMetered` as a fallback when capabilities aren't available).
 *    The network callbacks are treated purely as *triggers to re-query*, never as
 *    a second source of the value. That matters: on API 29–30
 *    `registerDefaultNetworkCallback` tracks the **system** default network, not
 *    the per-UID default, so with a VPN up the capabilities handed to
 *    `onCapabilitiesChanged` can describe a different network than the one
 *    `activeNetwork` (and therefore the `is_metered` command) reports. Deriving
 *    the event payload from those capabilities would make the event contradict
 *    the command.
 *  - With *no* network the state is reported as metered — the conservative answer
 *    for "only do this on unmetered", and what the framework helper does too.
 *  - **Threading.** `NetworkCallback`s are normally delivered on a binder thread,
 *    and `trigger()` ultimately evaluates JS in the webview. We register with the
 *    main-looper `Handler` overload (API 26+, and the app is minSdk 29) so
 *    callbacks arrive on the main thread; [publish] additionally posts if it ever
 *    finds itself off-main.
 *  - **Dedupe.** Repeated callbacks that don't change the effective value emit
 *    nothing. The one exception is [onResume] (see below).
 *  - **Registered once**, in [load], and torn down in [onDestroy].
 */
@TauriPlugin
class ConnectivityPlugin(private val activity: Activity) : Plugin(activity) {
    private val connectivityManager: ConnectivityManager? by lazy {
        activity.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
            as? ConnectivityManager
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    /** Last value handed to JS; null until the first emit. Main thread only. */
    private var lastMetered: Boolean? = null

    /** Non-null once the default-network callback is registered. Main thread only. */
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun load(webView: WebView) {
        super.load(webView)
        // Seed the dedupe baseline with the state at startup. JS gets this same
        // value from the `is_metered` command, so no event is needed here.
        lastMetered = currentMetered()
        Logger.info(TAG, "load: metered=$lastMetered")
        registerCallback()
    }

    override fun onDestroy() {
        unregisterCallback()
        super.onDestroy()
    }

    /**
     * Re-assert the current state on every foreground, bypassing the dedupe.
     *
     * A `trigger()` fired while the webview was frozen in the background can be
     * dropped between Kotlin and JS (the share-target plugin hit exactly this),
     * and by then [lastMetered] already holds the new value, so a deduped emit
     * would never resend it. One forced emit per foreground is cheap and makes
     * JS authoritative again.
     */
    override fun onResume() {
        super.onResume()
        publish(force = true)
    }

    /** Current metered state of the default network. */
    @Command
    fun isMetered(invoke: Invoke) {
        val metered = currentMetered()
        val ret = JSObject()
        ret.put("metered", metered)
        Logger.info(TAG, "isMetered -> $metered")
        invoke.resolve(ret)
    }

    // --- internals -----------------------------------------------------------

    private fun currentMetered(): Boolean {
        val cm = connectivityManager ?: return true
        return try {
            val network = cm.activeNetwork
            val caps = if (network != null) cm.getNetworkCapabilities(network) else null
            if (caps != null) {
                !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            } else {
                // No active network, or its capabilities raced away. The
                // framework helper returns true when offline, which is the
                // answer we want anyway.
                cm.isActiveNetworkMetered
            }
        } catch (e: SecurityException) {
            // Missing ACCESS_NETWORK_STATE. Fail to "metered".
            Logger.warn(TAG, "metered query denied: ${e.message}")
            true
        }
    }

    private fun registerCallback() {
        val cm = connectivityManager ?: return
        if (networkCallback != null) return

        // Every callback is only a "something moved, go look again" trigger: the
        // value always comes from currentMetered(). See the class doc — the
        // capabilities delivered here can belong to the system default network
        // rather than this UID's, so using them directly would let the event
        // disagree with the is_metered command under a VPN.
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                publish()
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                publish()
            }

            override fun onLost(network: Network) {
                // A replacement default network (if any) will follow with its
                // own onAvailable/onCapabilitiesChanged; dedupe absorbs the
                // intermediate churn.
                publish()
            }
        }

        try {
            cm.registerDefaultNetworkCallback(callback, mainHandler)
            networkCallback = callback
            Logger.info(TAG, "registered default network callback")
        } catch (e: SecurityException) {
            Logger.warn(TAG, "cannot observe networks: ${e.message}")
        } catch (e: RuntimeException) {
            // registerDefaultNetworkCallback throws TooManyRequestsException
            // (a RuntimeException) if the process leaks callbacks.
            Logger.warn(TAG, "failed to register network callback: ${e.message}")
        }
    }

    private fun unregisterCallback() {
        val cm = connectivityManager
        val callback = networkCallback ?: return
        networkCallback = null
        try {
            cm?.unregisterNetworkCallback(callback)
        } catch (e: IllegalArgumentException) {
            // Already unregistered — nothing to do.
        }
    }

    /**
     * Re-query [currentMetered] and emit `metered-changed` if it differs from the
     * last value we sent (or unconditionally when [force]).
     */
    private fun publish(force: Boolean = false) {
        val task = Runnable {
            val metered = currentMetered()
            if (!force && lastMetered == metered) return@Runnable
            lastMetered = metered
            val payload = JSObject()
            payload.put("metered", metered)
            Logger.info(TAG, "emit $EVENT_METERED_CHANGED metered=$metered force=$force")
            trigger(EVENT_METERED_CHANGED, payload)
        }
        if (Looper.myLooper() == Looper.getMainLooper()) task.run() else mainHandler.post(task)
    }
}
