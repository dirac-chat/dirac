package chat.dirac.host

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle
import android.net.Uri
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class OpenPickedArgs {
    var uri: String? = null
}

@InvokeArg
class CopySensitiveTextArgs {
    var text: String? = null
}

/**
 * Opens, for writing, the document the system's Save dialog returned: the
 * one thing the backend needs from Android's document providers to save a
 * file where the user picked. Only the backend calls it: no permission
 * grants it to the page.
 */
@TauriPlugin
class DocumentsPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun copySensitiveText(invoke: Invoke) {
        try {
            val text = invoke.parseArgs(CopySensitiveTextArgs::class.java).text
                ?: throw IllegalArgumentException()
            val clip = ClipData.newPlainText("Access Token", text)
            clip.description.extras = PersistableBundle().apply {
                putBoolean("android.content.extra.IS_SENSITIVE", true)
            }
            val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(clip)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("could not write to the clipboard")
        }
    }

    @Command
    fun openPicked(invoke: Invoke) {
        val uri = invoke.parseArgs(OpenPickedArgs::class.java).uri
        if (uri == null || !uri.startsWith("content://")) {
            invoke.reject("not a document address")
            return
        }
        try {
            // Write from the start and drop what the document held before.
            val fd = activity.contentResolver.openFileDescriptor(Uri.parse(uri), "wt")
                ?.detachFd()
            if (fd == null) {
                invoke.reject("the provider gave no file")
                return
            }
            val ret = JSObject()
            ret.put("fd", fd)
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject(e.message ?: e.toString())
        }
    }
}
