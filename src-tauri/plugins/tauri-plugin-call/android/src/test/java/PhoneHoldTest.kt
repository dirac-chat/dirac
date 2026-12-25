package chat.dirac.calls

import android.media.AudioManager.MODE_IN_CALL
import android.media.AudioManager.MODE_IN_COMMUNICATION
import android.media.AudioManager.MODE_NORMAL
import android.media.AudioManager.MODE_RINGTONE
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneHoldTest {
  private val asked = mutableListOf<Calls.Ask>()
  private val hold = PhoneHold { asked.add(it) }

  @Test
  fun aPhoneCallHoldsTheCallUntilItEnds() {
    hold.mode(MODE_IN_COMMUNICATION)
    assertEquals(emptyList<Calls.Ask>(), asked)
    hold.mode(MODE_IN_CALL)
    hold.mode(MODE_IN_CALL)
    assertTrue(hold.held)
    assertEquals(listOf(Calls.Ask.HOLD), asked)
    hold.mode(MODE_NORMAL)
    hold.mode(MODE_IN_COMMUNICATION)
    assertFalse(hold.held)
    assertEquals(listOf(Calls.Ask.HOLD, Calls.Ask.RESUME), asked)
    // The next one holds it again.
    hold.mode(MODE_IN_CALL)
    assertEquals(3, asked.size)
  }

  @Test
  fun aCallHearsHowItIsAsItBegins() {
    hold.begin(MODE_NORMAL)
    hold.mode(MODE_IN_COMMUNICATION)
    assertEquals(listOf(Calls.Ask.RESUME), asked)
    hold.begin(MODE_IN_CALL)
    hold.mode(MODE_IN_CALL)
    assertTrue(hold.held)
    assertEquals(listOf(Calls.Ask.RESUME, Calls.Ask.HOLD), asked)
    // Over while there was no call: the next one, of a page still held, goes on.
    hold.begin(MODE_NORMAL)
    assertFalse(hold.held)
    assertEquals(Calls.Ask.RESUME, asked.last())
  }

  @Test
  fun aPhoneThatRingsNeitherHoldsNorResumes() {
    hold.mode(MODE_RINGTONE)
    assertFalse(hold.held)
    hold.mode(MODE_IN_CALL)
    // Another one rings while the first is on hold.
    hold.mode(MODE_RINGTONE)
    assertTrue(hold.held)
    hold.mode(MODE_IN_CALL)
    assertEquals(listOf(Calls.Ask.HOLD), asked)
  }
}
