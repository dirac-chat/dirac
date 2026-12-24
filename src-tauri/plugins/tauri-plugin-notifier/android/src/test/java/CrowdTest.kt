package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CrowdTest {
  private val room = 1
  private val summary = 3
  // Android 11 and 12, on either side of the change.
  private val versions = mapOf(30 to 25, 31 to 50)

  // Rooms told of one after the other, the first longest ago, and a summary.
  private fun rooms(count: Int) = (1..count).map { Crowd.Shown("room-$it", room, it * 1000L, true) } +
    Crowd.Shown("summary", summary, 0, false)

  @Test
  fun aNewRoomAlwaysHasAPlaceAndTheRoomToldOfLongestAgoGivesIt() {
    for ((sdk, limit) in versions) {
      assertEquals(limit, Crowd.androidLists(sdk))
      val listed = rooms(limit - 1)
      val goes = Crowd.goes(listed.shuffled(), "room-new", room, sdk)
      assertEquals(listOf("room-1" to room, "room-2" to room), goes)
      assertTrue("and its group's summary", listed.size - goes.size + 2 <= limit)
    }
  }

  @Test
  fun nothingGivesWayWhileThereIsRoomOrForARoomThatIsShown() {
    for ((sdk, limit) in versions) {
      assertEquals(emptyList<Pair<String, Int>>(), Crowd.goes(rooms(limit - 3), "room-new", room, sdk))
      assertEquals(emptyList<Pair<String, Int>>(), Crowd.goes(rooms(limit - 1), "room-1", room, sdk))
      assertEquals(emptyList<Pair<String, Int>>(), Crowd.goes(emptyList(), "room-new", room, sdk))
    }
  }
}
