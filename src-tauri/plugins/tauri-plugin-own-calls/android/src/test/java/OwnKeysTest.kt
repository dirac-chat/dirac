package chat.dirac.owncalls

import org.junit.Assert.assertEquals
import org.junit.Test

class OwnKeysTest {
  private val given = mutableListOf<Pair<String, Int>>()
  private val keys = OwnKeys { name, index, _ -> given += name to index }
  private val key = ByteArray(32)

  @Test
  fun `the key comes before the name or after it`() {
    keys.set(0, key)
    assertEquals(emptyList<Any>(), given)
    keys.named("me", publishes = true)
    keys.set(1, key)
    assertEquals(listOf("me" to 0, "me" to 1), given)
  }

  @Test
  fun `a server this device only listens at does not rename it`() {
    keys.set(0, key)
    keys.named("me", publishes = true)
    // By another name, and by somebody else's.
    keys.named("hashed", publishes = false)
    keys.named("bob", publishes = false)
    keys.set(1, key)
    assertEquals(listOf("me" to 0, "me" to 1), given)
    assertEquals("me", keys.name)
  }

  @Test
  fun `another connection to publish at has all the keys`() {
    keys.named("me", publishes = true)
    keys.set(0, key)
    keys.set(1, key)
    given.clear()
    keys.named("hashed", publishes = true)
    assertEquals(setOf("hashed" to 0, "hashed" to 1), given.toSet())
  }
}
