package chat.dirac

import chat.dirac.backend.DiracBackend
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class DiracFirebaseMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        val push = DiracPushPayload.fromFcm(message.data) ?: return
        DiracPushWork.receive(applicationContext, push, message.priority == RemoteMessage.PRIORITY_HIGH)
    }

    // Matrix pushers use FCM registration tokens. onRegistered belongs to
    // Firebase's separate opt-in installation-ID registration flow.
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onNewToken(token: String) {
        DiracBackend.setPushToken(applicationContext, "fcm", token)
    }
}
