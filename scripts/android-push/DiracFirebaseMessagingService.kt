package chat.dirac

import chat.dirac.backend.DiracBackend
import chat.dirac.notifications.DiracNotifications
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class DiracFirebaseMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        DiracPushPayload.fromFcm(message.data)?.let { push ->
            DiracPushWork.receive(applicationContext, push, message.priority == RemoteMessage.PRIORITY_HIGH)
        }
        // After the push is on its way, which this must not hold up.
        DiracNotifications.notePushPriority(applicationContext, message.originalPriority, message.priority)
    }

    // More pushes waited for this phone than Firebase keeps (a hundred): it
    // dropped them all, and sends this in their place.
    override fun onDeletedMessages() = DiracPushWork.dropped(applicationContext)

    // Matrix pushers use FCM registration tokens. onRegistered belongs to
    // Firebase's separate opt-in installation-ID registration flow.
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onNewToken(token: String) {
        DiracBackend.setPushToken(applicationContext, "fcm", token)
    }
}
