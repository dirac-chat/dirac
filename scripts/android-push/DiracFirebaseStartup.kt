package chat.dirac

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Handler
import android.os.Looper
import chat.dirac.backend.DiracBackend
import com.google.firebase.messaging.FirebaseMessaging

// Loaded only in Firebase builds, in the same process as the app and service.
class DiracFirebaseStartup : ContentProvider() {
    @Suppress("DEPRECATION")
    override fun onCreate(): Boolean {
        val app = context?.applicationContext ?: return false
        // Run after Firebase's provider and Application.onCreate, even when
        // Android started the process for a push and there is no activity.
        Handler(Looper.getMainLooper()).post {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                DiracBackend.setPushToken(app, "fcm", token)
            }
        }
        return true
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?,
        selectionArgs: Array<out String>?): Int = 0
}
