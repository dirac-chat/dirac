package chat.dirac

import android.annotation.TargetApi
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Icon
import chat.dirac.notifications.DiracNotifications
import org.json.JSONObject

class DiracDebugPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == "chat.dirac.DEBUG_NOTIFICATION_ARTWORK") {
            inspectArtwork(context, intent)
            return
        }
        if (intent.action != "chat.dirac.DEBUG_PUSH") return
        val push = DiracPushPayload.fromFields(
            intent.getStringExtra("tag"),
            intent.getStringExtra("room_id"),
            intent.getStringExtra("event_id"),
            if (intent.hasExtra("unread")) intent.getIntExtra("unread", -1) else null,
            intent.getStringExtra("wake") == "verification",
        ) ?: return
        val high = intent.getBooleanExtra("high_priority", true)
        val recorded = DiracPushWork.receive(context.applicationContext, push, high)
        // As Firebase numbers priorities: 1 is high, 2 normal.
        val came = if (high) 1 else 2
        DiracNotifications.notePushPriority(
            context.applicationContext, intent.getIntExtra("sent_priority", came), came,
        )
        resultCode = if (recorded) Activity.RESULT_OK else Activity.RESULT_CANCELED
    }

    // Run by the tests alone, on a current emulator.
    @TargetApi(30)
    private fun inspectArtwork(context: Context, intent: Intent) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val shown = manager.activeNotifications.firstOrNull {
            it.tag == intent.getStringExtra("tag") && it.id == 1
        } ?: return
        val notification = shown.notification
        val messages = Notification.MessagingStyle.Message.getMessagesFromBundleArray(
            notification.extras.getParcelableArray(Notification.EXTRA_MESSAGES),
        )
        val sender = messages.lastOrNull()?.senderPerson?.icon
        val conversation = notification.getLargeIcon()
        val artwork = JSONObject()
            .put("sender", sample(context, sender))
            .put("conversation", sample(context, conversation))
            .put("publicIcon", notification.publicVersion?.getLargeIcon() != null)
            .put("publicMessages", notification.publicVersion?.extras?.containsKey(Notification.EXTRA_MESSAGES) == true)
            .put("key", shown.key)
        resultData = artwork.toString()
        resultCode = Activity.RESULT_OK
    }

    private fun sample(context: Context, icon: Icon?): JSONObject? {
        val drawable = icon?.loadDrawable(context) ?: return null
        val image = Bitmap.createBitmap(72, 72, Bitmap.Config.ARGB_8888)
        drawable.setBounds(0, 0, image.width, image.height)
        drawable.draw(Canvas(image))
        val pixel = image.getPixel(19, 21) and 0xffffff
        image.recycle()
        return JSONObject().put("type", icon.type).put("pixel", pixel)
    }
}
