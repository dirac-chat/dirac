package app.tauri.sharetarget

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Log

/**
 * Which addresses another app handed over, shared to this one or picked in
 * its window, are another app's content; see [ShareCheck].
 */
object OthersContent {
    /**
     * Splits [uris] into those that may be read and those that may not. With
     * `camera`, for a file input that asked for the camera, the picture it
     * took may be too.
     */
    @JvmStatic
    @JvmOverloads
    fun sort(context: Context, uris: List<Uri>, camera: Boolean = false): Pair<List<Uri>, List<Uri>> {
        val own = ownAuthorities(context)
        // As the address is read from its text, which is what is handed on.
        return ShareCheck.sort(uris.map { Uri.parse(it.toString()) }) {
            mayRead(context, own, it) ||
                camera && ShareCheck.isCameraPicture(it.scheme, it.authority, it.path, context.packageName)
        }
    }

    /**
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
        Log.w("ShareTarget", "could not list the app's own providers: ${e.message}")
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
}
