package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PostGateTest {
  /** Android as the gate sees it: posts are listed `lag` ms after they are made, unless shed. */
  private class FakeShade(val lag: Long = 60) {
    var time = 0L
    val sleeps = mutableListOf<Long>()
    val posts = mutableListOf<Pair<String, Long>>()
    val shed = mutableSetOf<String>()
    var throwOnNotify = false
    private val pending = mutableListOf<Triple<Long, PostGate.Listed?, Pair<String, Int>>>()
    private val shown = linkedMapOf<Pair<String, Int>, PostGate.Listed>()

    fun gate() = PostGate<String>(
      notify = { tag, id, version, text ->
        if (throwOnNotify) throw IllegalStateException("refused")
        posts.add(text to time)
        if (text !in shed) pending.add(Triple(time + lag, PostGate.Listed(tag, id, version), tag to id))
      },
      cancel = { tag, id -> pending.add(Triple(time + lag, null, tag to id)) },
      listed = {
        pending.filter { it.first <= time }.forEach { (_, listed, key) ->
          if (listed != null) shown[key] = listed else shown.remove(key)
        }
        pending.removeAll { it.first <= time }
        shown.values.toList()
      },
      clock = { time },
      sleep = { sleeps.add(it); time += it },
      firstVersion = 1,
    )
  }

  @Test
  fun aPostCountsOnlyOnceAndroidListsIt() {
    val shade = FakeShade()
    val gate = shade.gate()
    assertTrue(gate.post("room|a|!r", 1, "first"))
    // It waited for the listing, not just for the call to return.
    assertTrue(shade.time >= 60)
  }

  @Test
  fun aPostAndroidShedsOrRefusesIsNotTaken() {
    val shade = FakeShade()
    val gate = shade.gate()
    shade.shed.add("dropped")
    assertFalse(gate.post("room|a|!r", 1, "dropped"))
    shade.throwOnNotify = true
    assertFalse(gate.post("room|a|!r", 1, "refused"))
  }

  @Test
  fun anUpdateCountsOnlyWhenItsOwnVersionIsListed() {
    val shade = FakeShade()
    val gate = shade.gate()
    assertTrue(gate.post("room|a|!r", 1, "first"))
    // The first version stays listed; the update is shed.
    shade.shed.add("second")
    assertFalse(gate.post("room|a|!r", 1, "second"))
  }

  @Test
  fun artworkUpdatesOnlyTheSameStandingVersion() {
    val shade = FakeShade(lag = 0)
    val gate = shade.gate()
    val tag = "room|a|!r"
    assertTrue(gate.post(tag, 1, "message"))
    assertTrue(gate.post(tag, 1, "message with artwork", previousVersion = 1))
    assertFalse(gate.post(tag, 1, "stale artwork", previousVersion = 1))
    assertEquals(listOf("message", "message with artwork"), shade.posts.map { it.first })
  }

  @Test
  fun artworkDoesNotResurrectANotificationDismissedDuringThePostGap() {
    var now = 0L
    var standing: PostGate.Listed? = null
    val gate = PostGate<String>(
      notify = { tag, id, version, _ -> standing = PostGate.Listed(tag, id, version) },
      cancel = { _, _ -> standing = null },
      listed = { listOfNotNull(standing) },
      clock = { now },
      sleep = { now += it; standing = null },
      firstVersion = 1,
    )
    assertTrue(gate.post("room", 1, "message"))
    assertFalse(gate.post("room", 1, "artwork", previousVersion = 1))
    assertEquals(null, standing)
  }

  @Test
  fun postsAreSpacedSoAndroidDoesNotShedThem() {
    val shade = FakeShade(lag = 0)
    val gate = shade.gate()
    repeat(5) { assertTrue(gate.post("room|a|!r$it", 1, "m$it")) }
    val times = shade.posts.map { it.second }
    times.zipWithNext().forEach { (a, b) -> assertTrue("posts $a and $b too close", b - a >= PostGate.GAP_MS) }
  }

  @Test
  fun aRemovalCountsOnceAndroidNoLongerListsIt() {
    val shade = FakeShade()
    val gate = shade.gate()
    assertTrue(gate.post("room|a|!r", 1, "first"))
    assertTrue(gate.post("summary|a", 3, "summary"))
    val before = shade.time
    assertTrue(gate.withdraw(listOf("room|a|!r" to 1, "summary|a" to 3)))
    assertTrue(shade.time - before >= 60)
    assertEquals(true, gate.withdraw(emptyList()))
  }

  @Test
  fun aRemovalAndroidDoesNotApplyIsNotTaken() {
    val shade = FakeShade()
    val gate = PostGate<String>(
      notify = { _, _, _, _ -> },
      cancel = { _, _ -> },
      listed = { listOf(PostGate.Listed("room|a|!r", 1, 7)) },
      clock = { shade.time },
      sleep = { shade.time += it },
    )
    assertFalse(gate.withdraw(listOf("room|a|!r" to 1)))
  }
}
