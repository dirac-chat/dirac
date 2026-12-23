package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChannelSoundTest {
  // Android reads an address of one part as a resource's number, which a
  // later build can give to another, and one of two as its kind and name.
  @Test
  fun aSoundIsAddressedByItsNameWhichUpdatesOfTheAppKeep() {
    val address = ChannelSound.address("chat.dirac", "raw", "dirac_message")
    assertEquals("android.resource://chat.dirac/raw/dirac_message", address)
    val parts = address.removePrefix("android.resource://chat.dirac/").split('/')
    assertEquals(2, parts.size)
    assertTrue(parts.none { it.toIntOrNull() != null })
  }
}
