package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Test

class UnreadTest {
  @Test
  fun aNotificationNeverSaysFewerThanItShows() {
    assertEquals("5 new messages", Unread.words(Unread.of(counted = 1, shown = 5)))
    assertEquals("5 new messages", Unread.words(Unread.of(counted = 0, shown = 5)))
  }

  @Test
  fun whatIsCountedBeyondTheMessagesShownStays() {
    assertEquals("40 new messages", Unread.words(Unread.of(counted = 40, shown = 6)))
    assertEquals("New message", Unread.words(Unread.of(counted = 0, shown = 1)))
  }
}
