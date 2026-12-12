package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DowngradedPushesTest {
  private var stored: String? = null
  private fun pushes(keep: Int = DowngradedPushes.KEEP) = DowngradedPushes({ stored }, { stored = it }, keep)

  @Test
  fun onlyAPushSentHighThatCameLowerCounts() {
    val (unknown, high, normal) = listOf(0, 1, 2)
    assertTrue(DowngradedPushes.lowered(sent = high, came = normal))
    assertTrue(DowngradedPushes.lowered(sent = high, came = unknown))
    assertFalse(DowngradedPushes.lowered(sent = high, came = high))
    assertFalse(DowngradedPushes.lowered(sent = normal, came = normal))
    assertFalse(DowngradedPushes.lowered(sent = normal, came = high))
    assertFalse(DowngradedPushes.lowered(sent = unknown, came = normal))
  }

  @Test
  fun eachIsCountedWithItsTimeAndKnownInALaterRun() {
    assertEquals(DowngradedPushes.Noted(0, emptyList()), pushes().noted())
    pushes().note(1_000)
    pushes().note(2_000)
    // A new process reads what the last one kept: the count and the times alone.
    assertEquals(DowngradedPushes.Noted(2, listOf(1_000, 2_000)), pushes().noted())
    assertEquals("2 1000 2000", stored)
  }

  @Test
  fun allAreCountedAndTheLatestTimesKept() {
    repeat(5) { pushes(keep = 3).note(it.toLong()) }
    assertEquals(DowngradedPushes.Noted(5, listOf(2, 3, 4)), pushes().noted())
  }

  @Test
  fun aRecordThatCannotBeReadStartsAgain() {
    stored = "garbled"
    pushes().note(7)
    assertEquals(DowngradedPushes.Noted(1, listOf(7)), pushes().noted())
  }
}
