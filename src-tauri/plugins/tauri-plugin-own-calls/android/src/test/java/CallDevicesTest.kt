package chat.dirac.owncalls

import chat.dirac.owncalls.CallDevices.Device.CAMERA
import chat.dirac.owncalls.CallDevices.Device.MICROPHONE
import chat.dirac.owncalls.CallDevices.Refusal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallDevicesTest {
  private var changes = 0

  private fun devices(microphone: Boolean = true, camera: Boolean = false) =
    CallDevices(microphone, camera) { changes++ }

  /** Microphone, camera, sound: what is on. */
  private fun CallDevices.are() = Triple(on(MICROPHONE), on(CAMERA), hears)

  private val off = Triple(false, false, false)

  @Test
  fun `a hold turns all off and brings back what was chosen`() {
    val devices = devices(camera = true)
    devices.hold()
    assertEquals(off, devices.are())
    assertTrue(devices.chosen(MICROPHONE) && devices.chosen(CAMERA) && devices.soundChosen)
    devices.resume()
    assertEquals(Triple(true, true, true), devices.are())
  }

  @Test
  fun `a second hold or resume changes nothing and is not told`() {
    val devices = devices()
    devices.resume()
    assertEquals(0, changes)
    devices.hold()
    devices.hold()
    assertEquals(1, changes)
    devices.resume()
    devices.resume()
    assertEquals(2, changes)
    assertEquals(Triple(true, false, true), devices.are())
  }

  @Test
  fun `what is chosen right before a hold or in it counts after it`() {
    val before = devices(camera = true)
    before.choose(MICROPHONE, false)
    before.hold()
    before.resume()
    assertEquals(Triple(false, true, true), before.are())

    val within = devices()
    within.hold()
    within.choose(MICROPHONE, false)
    within.choose(CAMERA, true)
    assertEquals(off, within.are())
    within.resume()
    assertEquals(Triple(false, true, true), within.are())
  }

  @Test
  fun `a hold again before the devices are back changes no choice`() {
    val devices = devices(camera = true)
    repeat(3) {
      devices.hold()
      devices.resume()
    }
    assertEquals(Triple(true, true, true), devices.are())
  }

  @Test
  fun `nothing is refused in a hold or once it is off`() {
    val devices = devices(camera = true)
    devices.hold()
    devices.refuse(CAMERA, Refusal.UNAVAILABLE)
    devices.resume()
    assertTrue(devices.on(CAMERA))
    devices.choose(CAMERA, false)
    devices.refuse(CAMERA, Refusal.UNAVAILABLE)
    assertTrue(devices.refused.isEmpty())
  }

  @Test
  fun `a refused device is off until the user asks for it`() {
    val devices = devices(camera = true)
    devices.refuse(CAMERA, Refusal.BLOCKED)
    assertEquals(mapOf(CAMERA to Refusal.BLOCKED), devices.refused)
    assertFalse(devices.chosen(CAMERA))
    devices.hold()
    devices.resume()
    assertEquals(Triple(true, false, true), devices.are())
    devices.choose(CAMERA, true)
    assertTrue(devices.refused.isEmpty() && devices.on(CAMERA))
  }

  @Test
  fun `trying again in a hold asks for the refused once it is over`() {
    val devices = devices()
    devices.refuse(MICROPHONE, Refusal.UNAVAILABLE)
    devices.hold()
    devices.askAgain()
    assertEquals(off, devices.are())
    devices.resume()
    assertTrue(devices.on(MICROPHONE))
  }

  @Test
  fun `who hears nobody is not heard, and who speaks hears`() {
    val devices = devices()
    devices.chooseSound(false)
    assertEquals(off, devices.are())
    devices.chooseSound(true)
    assertEquals(Triple(false, false, true), devices.are())
    devices.chooseSound(false)
    devices.choose(MICROPHONE, true)
    assertEquals(Triple(true, false, true), devices.are())
  }
}
