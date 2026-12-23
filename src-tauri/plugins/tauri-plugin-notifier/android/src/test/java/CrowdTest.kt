package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CrowdTest {
  private val room = 1
  private val summary = 3

  // Rooms told of one after the other, the first longest ago, and a summary.
  private fun rooms(count: Int) = (1..count).map { Crowd.Shown("room-$it", room, it * 1000L, true) } +
    Crowd.Shown("summary", summary, 0, false)

  /** Android's side: it takes a notification it lists already, or one while there is room. */
  private fun takes(listed: Collection<Pair<String, Int>>, one: Pair<String, Int>) =
    one in listed || listed.size < Crowd.ANDROID_LISTS

  @Test
  fun aNewRoomAlwaysHasAPlaceAndTheRoomToldOfLongestAgoGivesIt() {
    val listed = rooms(120).toMutableList()
    listed.retainAll { !it.room || it.postTime <= 49_000 }
    assertEquals(Crowd.ANDROID_LISTS, listed.size)
    val new = "room-new" to room
    assertTrue("Android would drop it", !takes(listed.map { it.tag to it.id }, new))
    val goes = Crowd.goes(listed, new.first, new.second)
    assertEquals(listOf("room-1" to room, "room-2" to room), goes)
    val left = listed.map { it.tag to it.id } - goes.toSet()
    assertTrue(takes(left, new))
    assertTrue("and its group's summary", takes(left + new, "summary-other" to summary))
  }

  @Test
  fun nothingGivesWayWhileThereIsRoomOrForARoomThatIsShown() {
    assertEquals(emptyList<Pair<String, Int>>(), Crowd.goes(rooms(47), "room-new", room))
    assertEquals(emptyList<Pair<String, Int>>(), Crowd.goes(rooms(49), "room-1", room))
    assertEquals(emptyList<Pair<String, Int>>(), Crowd.goes(emptyList(), "room-new", room))
  }
}
