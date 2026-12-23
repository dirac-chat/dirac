package chat.dirac.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class OfferedTapTest {
  private val open = DiracNotifications.ACTION_OPEN
  private val extras = mapOf(
    DiracNotifications.EXTRA_ACCOUNT to "@ana:example.org",
    DiracNotifications.EXTRA_TAP_ID to "tap-1",
  )

  @Test
  fun aTapIsReadWithItsIdOrWithoutOne() {
    assertEquals("tap-1", OfferedTap.read(open, extras::get)?.id)
    val shortcut = OfferedTap.read(open, (extras - DiracNotifications.EXTRA_TAP_ID)::get)
    assertNotNull("a conversation's shortcut has none", shortcut)
    assertNull(shortcut?.id)
  }

  @Test
  fun anotherIntentIsNoTapAndNothingOfItIsRead() {
    assertNull(OfferedTap.read("android.intent.action.SEND") { throw AssertionError("read $it") })
    assertNull(OfferedTap.read(null, extras::get))
    assertNull(OfferedTap.read(open) { null })
  }

  @Test
  fun extrasThatCannotBeReadOpenTheAppAlone() {
    assertNull(OfferedTap.read(open) { throw RuntimeException("unreadable") })
    assertNull(OfferedTap.read(open) { if (it == DiracNotifications.EXTRA_TAP_ID) throw RuntimeException("unreadable") else extras[it] })
  }
}
