package chat.dirac.calls

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SoundRouteTest {
  private val ear = Output(1, Output.Kind.EARPIECE)
  private val speaker = Output(2, Output.Kind.SPEAKER)
  private val wired = Output(3, Output.Kind.WIRED)
  private val buds = Output(4, Output.Kind.BLUETOOTH, "Buds")
  private val voice = OngoingCall("1", "@a:x", "!r:x", "Ada", direct = true, muted = false, camera = false, held = false, since = null)
  private val video = voice.copy(camera = true)
  private val room = voice.copy(direct = false)

  private fun route(vararg outputs: Output) = SoundRoute().apply { available(outputs.toList(), initial = true) }

  @Test
  fun aVoiceCallInADirectChatIsOnTheEarpieceAndEveryOtherOnTheSpeaker() {
    val phone = route(ear, speaker)
    assertEquals(ear, phone.pick(voice))
    assertEquals(speaker, phone.pick(video))
    assertEquals(speaker, phone.pick(room))
    // The camera off again.
    assertEquals(ear, phone.pick(voice))
    assertEquals(speaker, route(speaker).pick(voice))
    assertNull(route().pick(voice))
  }

  @Test
  fun aHeadsetWinsAndTheDefaultIsBackWithoutIt() {
    val phone = route(ear, speaker, buds)
    assertEquals(buds, phone.pick(video))
    phone.available(listOf(ear, speaker, buds, wired))
    assertEquals(wired, phone.pick(voice))
    phone.available(listOf(ear, speaker, buds))
    assertEquals(buds, phone.pick(voice))
    phone.available(listOf(ear, speaker))
    assertEquals(ear, phone.pick(voice))
  }

  @Test
  fun whatTheUserChoseHoldsWhateverTheCameraDoes() {
    val phone = route(ear, speaker)
    assertTrue(phone.choose(ear.id))
    assertEquals(ear, phone.pick(video))
    assertTrue(phone.choose(speaker.id))
    assertEquals(speaker, phone.pick(voice))
    assertFalse(phone.choose(99))
    assertEquals(speaker, phone.pick(voice))
  }

  @Test
  fun aHeadsetConnectedAfterTheChoiceTakesOverAndGivesItBack() {
    val phone = route(ear, speaker, wired)
    phone.choose(speaker.id)
    assertEquals(speaker, phone.pick(voice))
    phone.available(listOf(ear, speaker, wired, buds))
    assertEquals(buds, phone.pick(voice))
    // The user wants the speaker all the same.
    phone.choose(speaker.id)
    assertEquals(speaker, phone.pick(voice))
    phone.available(listOf(ear, speaker, wired))
    assertEquals(speaker, phone.pick(voice))
    // Connected anew: another ID, another arrival.
    phone.available(listOf(ear, speaker, wired, buds.copy(id = 7)))
    assertEquals(7, phone.pick(voice)?.id)
    phone.available(listOf(ear, speaker, wired))
    assertEquals(speaker, phone.pick(voice))
  }

  @Test
  fun aChosenHeadsetThatIsGoneGivesWay() {
    val phone = route(ear, speaker, buds)
    phone.choose(buds.id)
    phone.available(listOf(ear, speaker))
    assertEquals(ear, phone.pick(voice))
  }
}
