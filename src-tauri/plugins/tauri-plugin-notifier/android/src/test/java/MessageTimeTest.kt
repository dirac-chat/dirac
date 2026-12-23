package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageTimeTest {
  private val hour = 60 * 60 * 1000L
  private val now = 1_800_000_000_000L

  // A phone that was off all night gets the evening's messages at once.
  @Test
  fun aMessageThatComesLateSaysWhenItWasSent() {
    assertEquals(now - 9 * hour, MessageTime.of(now - 9 * hour, now))
  }

  @Test
  fun aMessageWithoutATimeOrFromTheFutureIsOfNow() {
    assertEquals(now, MessageTime.of(null, now))
    assertEquals(now, MessageTime.of(now + hour, now))
  }

  // Android takes no notification said to be two weeks old.
  @Test
  fun aTimeAndroidWouldRefuseIsMovedToOneItTakes() {
    for (sent in listOf(0L, -1L, now - 15 * 24 * hour)) {
      val shown = MessageTime.of(sent, now)
      assertTrue(shown > now - 14 * 24 * hour && shown < now - 24 * hour)
    }
  }
}
