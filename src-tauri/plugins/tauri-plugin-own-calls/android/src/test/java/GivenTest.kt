package chat.dirac.owncalls

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GivenTest {
  private val given = Given<String>()

  @Test
  fun `a server takes nobody away who is at another`() {
    assertTrue(given.give("bob", by = 1, "at bob's"))
    assertFalse(given.give("bob", by = 2, null))
    assertEquals(emptySet<String>(), given.drop(2))
    assertEquals("at bob's", given["bob"])
  }

  @Test
  fun `who moves is seen at the new server whichever is told first`() {
    given.give("bob", by = 1, "old")
    assertTrue(given.give("bob", by = 2, "new"))
    assertFalse(given.give("bob", by = 1, null))
    assertEquals("new", given["bob"])
    assertTrue(given.give("bob", by = 2, null))
    assertTrue(given.give("bob", by = 3, "third"))
    assertEquals("third", given["bob"])
  }

  @Test
  fun `a connection that ends takes its own along`() {
    given.give("bob", by = 1, "1")
    given.give("bob", by = 2, "2")
    given.give("eve", by = 2, "3")
    assertEquals(setOf("bob", "eve"), given.drop(2))
    assertEquals("1", given["bob"])
    assertEquals(setOf("bob"), given.names)
  }
}
