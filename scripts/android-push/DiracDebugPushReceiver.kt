package chat.dirac

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import chat.dirac.backend.DiracBackend

class DiracDebugPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != "chat.dirac.DEBUG_PUSH") return
        val push = DiracPushPayload.fromFields(
            intent.getStringExtra("tag"),
            intent.getStringExtra("room_id"),
            intent.getStringExtra("event_id"),
            if (intent.hasExtra("unread")) intent.getIntExtra("unread", -1) else null,
        ) ?: return
        val pending = goAsync()
        DiracBackend.push(
            context.applicationContext, push.tag, push.roomId, push.eventId, push.unread ?: -1,
            intent.getBooleanExtra("high_priority", true),
        ) { handled ->
            pending.resultCode = if (handled) Activity.RESULT_OK else Activity.RESULT_CANCELED
            pending.finish()
        }
    }
}
