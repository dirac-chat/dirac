package chat.dirac

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class DiracDebugPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != "chat.dirac.DEBUG_PUSH") return
        val push = DiracPushPayload.fromFields(
            intent.getStringExtra("tag"),
            intent.getStringExtra("room_id"),
            intent.getStringExtra("event_id"),
            if (intent.hasExtra("unread")) intent.getIntExtra("unread", -1) else null,
        ) ?: return
        val recorded = DiracPushWork.receive(
            context.applicationContext, push, intent.getBooleanExtra("high_priority", true),
        )
        resultCode = if (recorded) Activity.RESULT_OK else Activity.RESULT_CANCELED
    }
}
