package chat.dirac.notifications

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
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

  /** Which message a tap opens. */
  private fun opens(room: String) =
    shadowOf(room(room).contentIntent).savedIntent.getStringExtra(DiracNotifications.EXTRA_EVENT_ID)

  @Test
  fun aRoomKeepsItsNewestMessagesInWhateverOrderTheyCome() {
    post(message("a", "newest", now - minute))
    for (i in 1..6) post(message("a", "older $i", now - hour + i * minute))
    assertEquals((2..6).map { "says older $it" } + "says newest", says("a"))
    assertEquals("says newest", text(room("a")))
    assertEquals("newest", opens("a"))
    assertEquals(now - minute, room("a").`when`)
  }

  @Test
  fun aMessageThatComesLateIsShownThoughNewerOnesFillTheRoom() {
    for (i in 1..6) post(message("a", "$i", now - hour + i * minute))
    post(message("a", "late", now - 2 * hour))
    assertEquals(listOf("says late") + (2..6).map { "says $it" }, says("a"))
  }

  @Test
  fun messagesOfWeeksAgoKeepTheirOrder() {
    val day = 24 * hour
    for (i in 1..3) post(message("a", "$i days", now - (20 + i) * day))
    assertEquals(listOf("says 3 days", "says 2 days", "says 1 days"), says("a"))
  }

  /** Whether Android plays the sound of the notification's channel for it. */
  private fun sounds(room: String) = room(room).groupAlertBehavior != Notification.GROUP_ALERT_SUMMARY

  @Test
  fun anOlderMessageMakesNoSoundOfItsOwnBesideTheNewest() {
    post(message("a", "newest", now - 1))
    assertTrue(sounds("a"))
    post(message("a", "older", now - hour))
    assertFalse(sounds("a"))
    // One that matters more than what shows is told as such.
    post(message("a", "mention", now - 2 * hour, DiracNotifications.CHANNEL_MENTIONS))
    assertTrue(sounds("a"))
    assertEquals(DiracNotifications.CHANNEL_MENTIONS, room("a").channelId)
    // And one that matters less takes nothing from it.
    post(message("a", "quiet", now - 3 * hour, DiracNotifications.CHANNEL_SILENT))
    assertFalse(sounds("a"))
    assertEquals(DiracNotifications.CHANNEL_MENTIONS, room("a").channelId)
    post(message("a", "next", now))
    assertTrue(sounds("a"))
  }

  // Rooms with a message each, that of "1" the oldest.
  private fun fill(rooms: Int) {
    DiracNotifications.ensureChannels(app)
    for (i in 1..rooms) {
      val old = Notification.Builder(app, DiracNotifications.CHANNEL_ROOMS)
        .setSmallIcon(R.drawable.dirac_notification)
        .setWhen(now - hour + i * minute)
        .build()
      old.extras.putString(DiracNotifications.EXTRA_ACCOUNT, account)
      manager.notify("room|$account|$i", 1, old)
    }
  }

  private fun aNewRoomHasAPlace(limit: Int) {
    // As many as Android lists: the rooms and their group's summary.
    fill(limit - 1)
    manager.notify("summary|$account", 3, listed("room|$account|1").clone())
    assertEquals(limit, manager.activeNotifications.size)
    post(message("new", "one", now))
    val tags = manager.activeNotifications.map { it.tag }
    assertTrue("$tags", "room|$account|new" in tags && "summary|$account" in tags)
    assertTrue("${tags.size} listed", tags.size <= limit)
    assertFalse("the oldest stays", "room|$account|1" in tags)
    assertTrue("a newer one went", "room|$account|${limit - 1}" in tags)
    fill(1)
    assertEquals(limit, manager.activeNotifications.size)
    post(JSONObject().put("kind", "test").put("channel", DiracNotifications.CHANNEL_DIRECT))
    assertTrue("no place for the test of the settings", manager.activeNotifications.size <= limit)
  }

  @Test
  @Config(sdk = [29])
  fun aNewRoomHasAPlaceOnAndroid10() = aNewRoomHasAPlace(25)

  @Test
  @Config(sdk = [30])
  fun aNewRoomHasAPlaceOnAndroid11() = aNewRoomHasAPlace(25)

  @Test
  @Config(sdk = [31])
  fun aNewRoomHasAPlaceOnAndroid12() = aNewRoomHasAPlace(50)

  @Test
  fun theRoomWhoseMessageIsOldestGivesWayHoweverLateItCame() {
    fill(47)
    post(message("late", "one", now - 5 * hour))
    post(message("new", "two", now))
    val tags = manager.activeNotifications.map { it.tag }
    assertFalse("$tags", "room|$account|late" in tags)
    assertTrue("$tags", "room|$account|1" in tags)
  }

  @Test
  fun aGroupIsDatedByItsNewestMessage() {
    post(message("a", "one", now - 8 * hour))
    post(message("b", "two", now - 9 * hour))
    val summary = listed("summary|$account")
    assertEquals(now - 8 * hour, summary.`when`)
    assertEquals("on a lock screen too", now - 8 * hour, summary.publicVersion.`when`)
    assertEquals(now - 9 * hour, room("b").publicVersion.`when`)
  }

  @Test
  fun whatIsTakenOutCountsNoMore() {
    for (i in 1..3) post(message("a", "$i", now - hour + i * minute, unread = i))
    fun takeOut(event: String) = assertTrue(DiracNotifications.cancel(app,
      JSONObject().put("account", account).put("roomId", "a").put("eventId", event).toString()))
    takeOut("3")
    assertEquals(listOf("says 1", "says 2"), says("a"))
    assertEquals("2 new messages", text(room("a").publicVersion))
    assertEquals(now - hour + 2 * minute, room("a").`when`)
    takeOut("1")
    val left = room("a")
    assertEquals(1, left.number)
    assertEquals("New message", text(left.publicVersion))
    assertEquals("Room a", left.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals(DiracNotifications.CHANNEL_ROOMS, left.channelId)
    assertFalse(sounds("a"))
    // Those beyond the messages shown still count.
    post(message("a", "4", now, unread = 9))
    takeOut("4")
    assertEquals(8, room("a").number)
  }
}
