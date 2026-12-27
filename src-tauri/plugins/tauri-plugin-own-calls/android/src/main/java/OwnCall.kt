package chat.dirac.owncalls

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.Room
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.RemoteVideoTrack
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoTrack
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import livekit.org.webrtc.EglBase
import org.json.JSONArray
import org.json.JSONObject

/**
 * A call, from its start to its end, with or without a screen: the backend's
 * side and the media side, tied together. Main thread only.
 */
internal class OwnCall(
  private val context: Context,
  val devices: CallDevices,
  private val signals: TestSignals?,
  // Whether it sends its sound where Android would; else somebody else says.
  private val routes: Boolean,
  private val hears: Hears
) {
  interface Hears {
    /** `state` is another one now. */
    fun changed()
    /** A step, for the test. */
    fun say(what: String) {}
    /** A picture came, went or is another one. */
    fun picture(id: String) {}
    fun reaction(from: String, emoji: String) {}
    /** All is let go of. `code` is empty where the user hung up. */
    fun ended(why: String, code: String)
  }

  /** Somebody in the call as the backend tells it: `id` is their user and device. */
  private class Person(told: JSONObject) {
    val user: String = told.getString("userId")
    val device: String = told.getString("deviceId")
    val id = "$user|$device"
    val own = told.getBoolean("own")
    val hand: Long? = if (told.isNull("hand")) null else told.getLong("hand")
    val names: List<String> = told.getJSONArray("names").strings()
  }

  /** What the user set for somebody, for this call. */
  private class Heard(val muted: Boolean, val volume: Double)

  private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
  // Needs LiveKit's native library.
  private val keys by lazy { CallKeys() }
  private val call = AtomicLong(0)
  // By the number the backend gives each connection.
  private val media = HashMap<Int, CallMedia>()
  private var publisher: CallMedia? = null
  private val egl by lazy { EglBase.create() }
  private val tracks = Given<VideoTrack>()
  private val peers = HashMap<Int, Set<String>>()
  private var people = emptyList<Person>()
  private var rings = false
  // By the person: what was last seen of them, also while their connection is away.
  private val seen = HashMap<String, CallMedia.Seen>()
  private val heard = HashMap<String, Heard>()
  // By our own names. No picture is fetched before the page has said where it
  // goes; the test's screen never says.
  private var shown: Map<String, Track.Dimensions>? = if (routes) null else emptyMap()
  private var joined = false
  private var due = false
  private var ending = false
  private var over = false

  var front = true
    private set

  /** Whether one's own background is blurred. Set before the camera starts, so that nobody sees it first. */
  @Volatile var blurs = false

  fun start(account: String, room: String, begin: String) {
    io.livekit.android.LiveKit.init(context)
    if (!plain) {
      // LiveKit 2.32 puts the DTLS handshake into the first packets
      // (`WebRTC-IceHandshakeDtls`), and sets that once in a process.
      // LiveKit's servers take a first packet of 512 bytes at most over TCP,
      // where they go when UDP is blocked or was just lost: this device then
      // got nobody's sound and pictures.
      // WebRTC sends a camera in three sizes. Where it has to make them all
      // smaller, as on a warm phone, it leaves the smallest one out, unless
      // told not to: whoever gets that one saw this device stand still until
      // it was better.
      livekit.org.webrtc.PeerConnectionFactory.initializeFieldTrials("WebRTC-LegacySimulcastLayerLimit/Disabled/")
      plain = true
    }
    keys
    call.set(OwnCallNative.start(account, room, begin, native))
    running = this
    pictures?.source = source
  }

  private val native = object : OwnCallNative.Hears {
    private fun names(list: String) = JSONArray(list).strings()

    private fun main(act: () -> Unit) {
      scope.launch { act() }
    }

    override fun connect(
      server: Int, url: String, token: String, publish: Boolean, encrypted: Boolean, elsewhere: Boolean
    ) = main {
      if (!ending) {
        val one = CallMedia(
          context, scope, keys.takeIf { encrypted }, signals, publish, elsewhere, egl, routes, ::volume,
          { blurs }, MediaHears(server)
        )
        media.put(server, one)?.close()
        if (publish) publisher = one
        one.setPeers(peers[server].orEmpty())
        one.setFront(front)
        one.setShown(shown)
        tell(one)
        one.connect(url, token)
      }
    }

    override fun close(server: Int) = main { drop(server) }

    override fun ownKey(index: Int, key: ByteArray) = main { keys.setOwn(index, key) }

    override fun useOwnKey(index: Int) = main {
      keys.useOwn(index)
      publisher?.useKey(index)
      hears.say("own key $index")
    }

    override fun peerKey(identities: String, index: Int, key: ByteArray) = main {
      val names = names(identities)
      for (identity in names) keys.setPeer(identity, index, key)
      hears.say("key $index of ${names.firstOrNull()}")
    }

    override fun peers(server: Int, identities: String) = main {
      val names = names(identities).toSet()
      peers[server] = names
      media[server]?.setPeers(names)
      hears.say("peers of $server $names")
    }

    override fun people(all: String) = main {
      val list = JSONArray(all)
      people = List(list.length()) { Person(list.getJSONObject(it)) }
      val there = people.map { it.id }.toSet()
      seen.keys.retainAll(there)
      pictures?.follow()
      changed()
    }

    override fun ringing(on: Boolean) = main {
      rings = on
      changed()
    }

    override fun reaction(from: String, emoji: String) = main { hears.reaction(from, emoji) }

    override fun step(what: String) = main {
      hears.say("step $what")
      if (what == "joined" && !joined) {
        joined = true
        changed()
      }
    }

    override fun ended(why: String, code: String) = main {
      // Without its text, which can name the homeserver and the room.
      hears.say("ended ${code.ifEmpty { "hung up" }}")
      end(why, code)
    }
  }

  private inner class MediaHears(private val server: Int) : CallMedia.Hears {
    override fun state(what: String) = hears.say("media $server $what")

    override fun changed() = this@OwnCall.changed()

    override fun connected() = OwnCallNative.connected(call.get(), server)

    override fun lost() {
      if (ending) return
      drop(server)
      OwnCallNative.lost(call.get(), server)
    }

    override fun video(from: String, share: Boolean, track: RemoteVideoTrack?) {
      val picture = CallMedia.Picture(from, share)
      if (tracks.give(picture.id, server, track)) given(setOf(picture.id))
    }

    override fun ownVideo(track: LocalVideoTrack) {
      if (tracks.give(OWN, server, track)) given(setOf(OWN))
    }

    override fun refused(device: CallDevices.Device, why: CallDevices.Refusal) {
      hears.say("$device refused: $why")
      devices.refuse(device, why)
    }
  }

  private val source = object : CallPictures.Source {
    // The page knows people and not their names at a media server.
    private fun ids(id: String): List<String> {
      if (id == OWN) return listOf(OWN)
      val asked = CallMedia.Picture.of(id)
      val names = people.firstOrNull { it.id == asked.from }?.names.orEmpty()
      return names.map { CallMedia.Picture(it, asked.share).id }
    }

    override fun track(id: String) = ids(id).firstNotNullOfOrNull { tracks[it] }

    override fun prepare(view: TextureViewRenderer) =
      view.init(egl.eglBaseContext, null)

    // As in a mirror, like everywhere else; the back camera is not.
    override fun mirrored(id: String) = id == OWN && front

    override fun waits(id: String) = id != OWN

    override fun seen(sizes: Map<String, Track.Dimensions>) {
      val all = sizes.flatMap { (id, size) -> ids(id).map { it to size } }.toMap()
      shown = all
      for (one in media.values) one.setShown(all)
    }
  }

  private fun drop(server: Int) {
    val one = media.remove(server) ?: return
    if (publisher === one) publisher = null
    peers.remove(server)
    one.close()
    given(tracks.drop(server))
    changed()
  }

  private fun given(ids: Set<String>) {
    if (ids.isEmpty()) return
    ids.forEach(hears::picture)
    pictures?.follow()
  }

  private fun dropAll() {
    for (server in media.keys.toList()) drop(server)
  }

  /** Somebody's picture, for the test screen. */
  fun track(id: String) = tracks[id]
  val shownNames get() = tracks.names

  // Whose pictures the test screen shows.
  val room: Room? get() = (publisher ?: media.values.firstOrNull())?.room

  /** The user's own word. One that Android does not allow is refused in the same moment. */
  fun choose(device: CallDevices.Device, on: Boolean) =
    devices.choose(device, on, if (on && !allowed(device)) CallDevices.Refusal.BLOCKED else null)

  private fun allowed(device: CallDevices.Device) = context.checkSelfPermission(
    if (device == CallDevices.Device.CAMERA) Manifest.permission.CAMERA else Manifest.permission.RECORD_AUDIO
  ) == PackageManager.PERMISSION_GRANTED

  fun flip() {
    front = !front
    publisher?.setFront(front)
    pictures?.follow()
    changed()
  }

  /** How somebody is heard here; the others hear them as before. */
  fun hear(person: String, muted: Boolean, volume: Double) {
    heard[person] = Heard(muted, volume.coerceIn(0.0, 1.0))
    for (one in media.values) one.volumesChanged()
    changed()
  }

  private fun volume(identity: String): Double {
    val one = people.firstOrNull { identity in it.names }?.let { heard[it.id] } ?: return 1.0
    return if (one.muted) 0.0 else one.volume
  }

  fun hand(up: Boolean) = OwnCallNative.hand(call.get(), up)

  fun react(emoji: String, name: String) = OwnCallNative.react(call.get(), emoji, name)

  /** `devices` changed. */
  fun apply() {
    for (one in media.values) tell(one)
    changed()
  }

  private fun tell(one: CallMedia) = one.setDevices(
    devices.on(CallDevices.Device.MICROPHONE), devices.on(CallDevices.Device.CAMERA), devices.hears
  )

  /** All of the call as it is now, for the page. */
  fun state(): JSONObject {
    val here = JSONObject()
      .put("joined", joined)
      .put("ringing", rings)
      .put("reconnecting", joined && publisher?.room?.state != Room.State.CONNECTED)
      .put("microphone", devices.on(CallDevices.Device.MICROPHONE))
      .put("camera", devices.on(CallDevices.Device.CAMERA))
      .put("sound", devices.hears)
      .put("held", devices.held)
      .put("front", front)
      .put("chosen", JSONObject()
        .put("microphone", devices.chosen(CallDevices.Device.MICROPHONE))
        .put("camera", devices.chosen(CallDevices.Device.CAMERA))
        .put("sound", devices.soundChosen))
      .put("refused", JSONObject().also { all ->
        devices.refused.forEach { (device, why) -> all.put(device.name.lowercase(), why.name.lowercase()) }
      })
    val all = JSONArray()
    for (person in people) {
      val told = JSONObject()
        .put("id", person.id).put("userId", person.user).put("deviceId", person.device).put("own", person.own)
      person.hand?.let { told.put("hand", it) }
      val now = media.values.firstNotNullOfOrNull { it.seen(person) }
      now?.let { seen[person.id] = it }
      // Before they are at a media server nobody knows what they have on.
      val last = seen[person.id]
      if (person.own) {
        told.put("microphone", devices.on(CallDevices.Device.MICROPHONE))
          .put("camera", devices.on(CallDevices.Device.CAMERA)).put("share", false)
          .put("speaks", devices.on(CallDevices.Device.MICROPHONE) && publisher?.speaks == true)
      } else {
        last?.let { told.put("microphone", it.microphone) }
        told.put("camera", last?.camera == true).put("share", last?.share == true).put("speaks", now?.speaks == true)
      }
      heard[person.id]?.let { told.put("muted", it.muted).put("volume", it.volume) }
      all.put(told)
    }
    return here.put("people", all)
  }

  private fun CallMedia.seen(person: Person) = if (person.own) null else seen(person.names)

  // Many things change at once: they are told once.
  private fun changed() {
    if (due || over) return
    due = true
    scope.launch {
      delay(TOGETHER_MS)
      due = false
      if (!over) hears.changed()
    }
  }

  /** Leaves. The media stops at once, whatever becomes of the leave. */
  fun hangUp() {
    if (ending) return
    ending = true
    hears.say("hang up")
    dropAll()
    OwnCallNative.hangUp(call.get())
    scope.launch {
      delay(LEAVE_MS)
      end("hung up", "")
    }
  }

  private fun end(why: String, code: String) {
    if (over) return
    close()
    hears.ended(why, code)
  }

  /** Lets go of all at once. */
  fun close() {
    if (over) return
    ending = true
    dropAll()
    over = true
    call.getAndSet(0).let { if (it != 0L) OwnCallNative.close(it) }
    pictures?.let { if (it.source === source) it.source = null }
    egl.release()
    scope.cancel()
    if (running === this) running = null
  }

  companion object {
    /** LiveKit's own switches are off, for this process. */
    private var plain = false

    const val OWN = "me"
    private const val LEAVE_MS = 5000L
    private const val TOGETHER_MS = 40L

    var running: OwnCall? = null
      private set

    // The page's, as long as there is one.
    var pictures: CallPictures? = null
      set(value) {
        field?.clear()
        field = value
        value?.source = running?.source
      }
  }
}

internal fun JSONArray.strings() = List(length()) { getString(it) }
