package chat.dirac.notifications

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** What Android lists after the backend's requests, on Android's own classes. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DiracNotificationsTest {
  private val account = "@ana:example.test"
  private val minute = 60_000L
  private val hour = 60 * minute
  private val now = System.currentTimeMillis()
  private val app: Application get() = RuntimeEnvironment.getApplication()
  private val manager: NotificationManager
    get() = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  @Before
  fun aNewProcess() {
    // The object outlives a test, and keeps the application it was first given.
    DiracNotifications::class.java.getDeclaredField("gate").apply { isAccessible = true }.set(null, null)
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
  }

  private fun message(
    room: String,
    event: String,
    sent: Long,
    channel: String = DiracNotifications.CHANNEL_ROOMS,
    unread: Int = 1,
  ) = JSONObject()
    .put("kind", "message")
    .put("account", account)
    .put("accountName", "Ana")
    .put("roomId", room)
    .put("roomName", "Room $room")
    .put("eventId", event)
    .put("ts", sent)
    .put("sender", "@bo:example.test")
    .put("senderName", "Bo")
    .put("text", "says $event")
    .put("content", true)
    .put("channel", channel)
    .put("unread", unread)

  private fun post(request: JSONObject) =
    assertEquals(DiracNotifications.POSTED, DiracNotifications.post(app, request.toString()))

  private fun listed(tag: String): Notification =
    manager.activeNotifications.single { it.tag == tag }.notification

  private fun room(room: String) = listed("room|$account|$room")

  private fun messages(room: String) =
    NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(room(room))!!.messages

  private fun says(room: String) = messages(room).map { it.text.toString() }

  private fun text(notification: Notification) =
    notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()

  @Test
  fun aChannelNamesItsSound() {
    DiracNotifications.ensureChannels(app)
    fun sound(channel: String) = manager.getNotificationChannel(channel).sound.toString()
    assertEquals("android.resource://chat.dirac/raw/dirac_message", sound(DiracNotifications.CHANNEL_DIRECT))
    assertEquals("android.resource://chat.dirac/raw/dirac_invite", sound(DiracNotifications.CHANNEL_INVITATIONS))
  }

  @Test
  fun aMessageIsDatedByWhenItWasSent() {
    post(message("a", "one", now - 9 * hour))
    assertEquals(now - 9 * hour, room("a").`when`)
    assertEquals(listOf(now - 9 * hour), messages("a").map { it.timestamp })
  }

  @Test
  fun aRoomSaysAtLeastAsManyAreNewAsItShows() {
    for (i in 1..3) post(message("a", "$i", now - hour + i))
    assertEquals(listOf("says 1", "says 2", "says 3"), says("a"))
    assertEquals(3, room("a").number)
    assertEquals("3 new messages", text(room("a").publicVersion))
    post(message("a", "4", now, unread = 9))
    assertEquals("9 new messages", text(room("a").publicVersion))
  }
}
