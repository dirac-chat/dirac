package chat.dirac.calls

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallLifeTest {
  private class FakeAndroid : CallLife.Android {
    var microphone = true
    var camera = true
    var takes = true
    val did = mutableListOf<String>()

    override fun microphoneAllowed() = microphone
    override fun cameraAllowed() = camera
    override fun launch(): Boolean {
      did.add("launch")
      return takes
    }
    override fun stop() {
      did.add("stop")
    }
  }

  private class FakeService(var refuses: (CallLife.Devices) -> Boolean = { false }) : CallLife.Service {
    val did = mutableListOf<String>()

    override fun foreground(call: OngoingCall, devices: CallLife.Devices): Boolean {
      did.add(
        listOfNotNull("microphone".takeIf { devices.microphone }, "camera".takeIf { devices.camera })
          .joinToString("+")
      )
      return !refuses(devices)
    }
    override fun show(call: OngoingCall) {
      did.add("show ${call.name}${if (call.muted) " muted" else ""}")
    }
  }

  private val android = FakeAndroid()
  private val life = CallLife(android)
  private val call = OngoingCall("1", "@a:x", "!r:x", "Ada", direct = true, muted = false, camera = false, held = false, since = null)

  @Test
  fun aCallHasItsServiceUntilItEnds() {
    val service = FakeService()
    life.set(call)
    assertFalse(life.running)
    assertTrue(life.started(service))
    assertTrue(life.running)
    life.set(call.copy(muted = true))
    life.end("1")
    assertNull(life.call)
    life.gone(service)
    assertFalse(life.running)
    assertEquals(listOf("launch", "stop"), android.did)
    assertEquals(listOf("microphone", "show Ada", "show Ada muted"), service.did)
  }

  @Test
  fun noServiceStaysWithoutACall() {
    // Ended before Android had the service up.
    life.set(call)
    life.end()
    val service = FakeService()
    assertFalse(life.started(service))
    assertEquals(emptyList<String>(), service.did)
    // Started by an old notification's button.
    assertFalse(CallLife(android).started(FakeService()))
    // The end of a call that never was starts and stops nothing.
    android.did.clear()
    life.end()
    assertEquals(emptyList<String>(), android.did)
  }

  @Test
  fun aLateEndOfAnEarlierCallLeavesTheNewOne() {
    life.set(call)
    life.started(FakeService())
    life.set(call.copy(id = "2"))
    life.end("1")
    assertEquals("2", life.call?.id)
    assertEquals(listOf("launch"), android.did)
  }

  @Test
  fun theCameraIsAskedForWhileItIsOn() {
    val service = FakeService()
    life.set(call)
    life.started(service)
    life.set(call.copy(camera = true))
    life.set(call.copy(camera = true, muted = true))
    life.set(call)
    assertEquals(
      listOf(
        "microphone", "show Ada", "microphone+camera", "show Ada", "show Ada muted", "microphone", "show Ada",
      ),
      service.did,
    )
  }

  @Test
  fun withoutTheCameraRatherThanNotAtAll() {
    val service = FakeService { it.camera }
    life.set(call.copy(camera = true))
    assertTrue(life.started(service))
    assertEquals(listOf("microphone+camera", "microphone", "show Ada"), service.did)
    // Refused by the user: never asked for.
    android.camera = false
    val other = FakeService()
    val second = CallLife(android)
    second.set(call.copy(camera = true))
    second.started(other)
    assertEquals(listOf("microphone", "show Ada"), other.did)
  }

  @Test
  fun itNamesOnlyWhatTheUserAllowed() {
    android.microphone = false
    val service = FakeService()
    life.set(call.copy(camera = true))
    assertTrue(life.started(service))
    // The microphone allowed later in the call.
    android.microphone = true
    life.set(call.copy(camera = true, muted = true))
    assertEquals(
      listOf("camera", "show Ada", "microphone+camera", "show Ada muted"),
      service.did,
    )
    // The camera off again without the microphone: nothing is left to name.
    android.microphone = false
    life.set(call)
    assertFalse(life.running)
    assertEquals(listOf("launch", "stop"), android.did)
    life.gone(service)
    android.microphone = true
    life.set(call)
    assertTrue(life.started(FakeService()))
    assertEquals(listOf("launch", "stop", "launch"), android.did)
  }

  @Test
  fun aRefusedServiceIsTriedAgainInFront() {
    android.microphone = false
    life.set(call)
    assertEquals(emptyList<String>(), android.did)
    // The user gave it in the call.
    android.microphone = true
    life.cameToFront()
    assertFalse(life.started(FakeService { true }))
    assertFalse(life.running)
    life.cameToFront()
    val service = FakeService()
    assertTrue(life.started(service))
    life.cameToFront()
    assertEquals(listOf("launch", "launch"), android.did)
    // Stopped by Android in the call: back with the app.
    life.gone(service)
    life.cameToFront()
    assertEquals(3, android.did.size)
  }

  @Test
  fun aDeviceRefusedOffScreenIsNamedOnceInFront() {
    var front = false
    val service = FakeService { it.camera && !front }
    life.set(call)
    life.started(service)
    val video = call.copy(camera = true)
    life.set(video)
    life.cameToFront()
    front = true
    service.did.clear()
    life.cameToFront()
    // Named now, and not again.
    life.cameToFront()
    life.set(video)
    assertEquals(listOf("microphone+camera", "show Ada"), service.did)
    assertEquals(listOf("launch"), android.did)
  }

  @Test
  fun theCameraIsKeptOffScreen() {
    val service = FakeService()
    val video = call.copy(camera = true)
    life.set(video)
    life.started(service)
    life.leftFront()
    // On its way back after a phone call.
    life.set(call)
    life.set(video)
    life.set(call)
    assertEquals(listOf("microphone+camera", "show Ada", "show Ada", "show Ada", "show Ada"), service.did)
    // Off after all.
    life.cameToFront()
    assertEquals("microphone", service.did.last())
    // Taken back by the user meanwhile: not named.
    life.set(video)
    life.leftFront()
    android.camera = false
    life.set(call)
    assertEquals(listOf("microphone", "show Ada"), service.did.takeLast(2))
  }

  @Test
  fun aServiceWithTheCameraAloneIsKeptOffScreenToo() {
    android.microphone = false
    val service = FakeService()
    val video = call.copy(camera = true)
    life.set(video)
    life.started(service)
    life.leftFront()
    life.set(call)
    life.set(video)
    assertTrue(life.running)
    assertEquals(listOf("launch"), android.did)
    // Off after all: nothing is left to name once the app is in front.
    life.set(call)
    assertTrue(life.running)
    life.cameToFront()
    assertFalse(life.running)
    assertEquals(listOf("launch", "stop"), android.did)
  }

  @Test
  fun aLaunchAndroidDoesNotTakeIsTriedAgain() {
    android.takes = false
    life.set(call)
    life.set(call.copy(muted = true))
    assertEquals(listOf("launch", "launch"), android.did)
  }
}
