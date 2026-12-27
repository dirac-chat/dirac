package chat.dirac.owncalls

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import io.livekit.android.AudioOptions
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.RoomOptions
import io.livekit.android.audio.AudioProcessorOptions
import io.livekit.android.audio.NoAudioHandler
import io.livekit.android.e2ee.E2EEManager
import io.livekit.android.e2ee.E2EEOptions
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.ConnectionState
import io.livekit.android.room.RTCEngine
import io.livekit.android.room.Room
import io.livekit.android.room.network.ReconnectContext
import io.livekit.android.room.network.ReconnectPolicy
import io.livekit.android.room.participant.Participant
import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalAudioTrack
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.RemoteAudioTrack
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.RemoteVideoTrack
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.TrackPublication
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.video.CameraCapturerUtils
import io.livekit.android.room.track.video.CameraCapturerWithSize
import java.net.UnknownHostException
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import livekit.org.webrtc.CameraVideoCapturer
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.FrameCryptor
import livekit.org.webrtc.RTCStatsReport

// One connection to the media server. Everything runs on the scope's one
// thread. A connection that is lost for good is not used again.
internal class CallMedia(
  private val context: Context,
  private val scope: CoroutineScope,
  // None in a room that is not encrypted.
  private val keys: CallKeys?,
  private val signals: TestSignals?,
  // This device's microphone and camera go here; else it only listens.
  private val publishes: Boolean,
  // Somebody else's: public addresses only.
  elsewhere: Boolean,
  // Of the whole call: a picture's view outlives the connection.
  private val egl: EglBase,
  // LiveKit says where Android's sound goes; else the app's own service does.
  routes: Boolean,
  // How loud somebody is, by their name here.
  private val volume: (String) -> Double,
  // Whether one's own background is blurred now. Asked on the camera's thread.
  private val blurs: () -> Boolean,
  private val hears: Hears
) {
  interface Hears {
    fun state(what: String)
    // Somebody came, went, speaks, or has something else on.
    fun changed()
    fun connected()
    fun lost()
    // Somebody's camera, or the screen they share.
    fun video(from: String, share: Boolean, track: RemoteVideoTrack?)
    fun ownVideo(track: LocalVideoTrack)
    fun refused(device: CallDevices.Device, why: CallDevices.Refusal)
  }

  // What somebody has on.
  data class Seen(val microphone: Boolean, val camera: Boolean, val share: Boolean, val speaks: Boolean)

  // A picture somebody sends.
  data class Picture(val from: String, val share: Boolean) {
    // Its name to the page.
    val id get() = (if (share) "share:" else "camera:") + from

    companion object {
      fun of(id: String) = Picture(id.substringAfter(':'), id.startsWith("share:"))
    }
  }

  val room: Room = LiveKit.create(
    context,
    RoomOptions(e2eeOptions = keys?.let { E2EEOptions(keyProvider = it) }, reconnectPolicy = Again(if (publishes) OWN_TRIES else TRIES)),
    LiveKitOverrides(
      okHttpClient = if (elsewhere) elsewhere().client else null,
      eglBase = egl,
      audioOptions = AudioOptions(
        audioHandler = if (routes) null else NoAudioHandler(),
        audioProcessorOptions = signals?.let { AudioProcessorOptions(capturePostProcessor = it.voice) }
      )
    )
  )
  private val power = context.getSystemService(PowerManager::class.java)
  private var peers = emptySet<String>()
  private var closed = false
  private var sendsVoice = false
  private var sendsPicture = false
  private var plays = true
  private var front = true
  // Which of the two `picture` was last asked for.
  private var pictureFront = true
  private var shown: Map<String, Track.Dimensions>? = null
  private var voice: LocalAudioTrack? = null
  private var picture: LocalVideoTrack? = null
  private val changed = Channel<Unit>(Channel.CONFLATED)
  private val interrupted = ArrayList<Long>()
  // What LiveKit took down to reconnect, and publishes anew itself after it
  // said that it has: to publish it here too would be twice at once.
  private val returning = HashSet<Track.Source>()
  private var reconnects = 0
  // Those whose publishing failed. When the connection was torn while a track
  // was asked for, LiveKit's server has every later request for that one wait
  // behind it for good: the next try is another track.
  private val spoiled = HashSet<Track>()
  private val dead = HalfDead()
  private val back = HalfBack()
  // How often the server has answered on the way in, and when it last did.
  private var answers = -1L
  private var answeredAt = -ANSWERED_MS

  // Comes again after a second or so. After so many times it is lost, and
  // the backend says when the next connection is due.
  private class Again(private val times: Int) : ReconnectPolicy {
    override fun getNextRetryDelay(context: ReconnectContext): Duration? = when {
      context.retryCount >= times -> null
      context.retryCount < 3 -> 200.milliseconds
      else -> 1200.milliseconds
    }
  }


  fun connect(url: String, token: String) {
    scope.launch {
      room.events.collect { heard(it) }
    }
    scope.launch {
      try {
        // Not over the one connection LiveKit 2.32 prefers. There the server asks
        // for offers while this side publishes, and LiveKit forgets to send an offer
        // when the next is asked for before it is out (`debounce` cancels it halfway):
        // then nothing new is sent or received until the next reconnect.
        room.connect(url, token, ConnectOptions(audio = false, video = false, singlePeerConnection = false))
        // Before anything is published: a track without a key sends nothing.
        room.localParticipant.identity?.let { keys?.setIdentity(it.value, publishes) }
        hears.state("connected as ${room.localParticipant.identity?.value}")
        hears.connected()
        scope.launch { watch() }
        if (publishes) send()
      } catch (error: CancellationException) {
        throw error
      } catch (error: Exception) {
        // Without its text, which can name the address with the token.
        hears.state("not connected: ${error.javaClass.simpleName}")
        if (!closed) hears.lost()
      }
    }
  }

  // What the user has on and off now, and which camera. What goes off is
  // silent at once, also while it is still being published.
  fun setDevices(microphone: Boolean, camera: Boolean, plays: Boolean) {
    sendsVoice = microphone
    sendsPicture = camera
    if (!microphone) voice?.enabled = false
    if (!camera) picture?.enabled = false
    if (plays != this.plays) {
      this.plays = plays
      admitAll()
    }
    changed.trySend(Unit)
  }

  // One after the other: two offers must not meet (see `connect`).
  private suspend fun send() {
    changed.trySend(Unit)
    for (change in changed) {
      microphone()
      camera()
    }
  }

  private suspend fun microphone() {
    val me = room.localParticipant
    if (me.getTrackPublication(Track.Source.MICROPHONE) == null) {
      if (!sendsVoice || !mayPublish) return
      if (!allowed(Manifest.permission.RECORD_AUDIO)) {
        return hears.refused(CallDevices.Device.MICROPHONE, CallDevices.Refusal.BLOCKED)
      }
      voice?.takeIf(spoiled::remove)?.let {
        voice = null
        it.stop()
        it.stopPrewarm()
        it.dispose()
      }
      val track = voice ?: me.createAudioTrack().also { voice = it }
      track.prewarm()
      track.start()
      if (!me.publishAudioTrack(track)) {
        track.stop()
        track.stopPrewarm()
        return failed("microphone", track)
      }
      hears.state("microphone published")
      if (sendsVoice) flowing(track)
    }
    settle(Track.Source.MICROPHONE, voice, sendsVoice)
  }

  private suspend fun camera() {
    val me = room.localParticipant
    if (me.getTrackPublication(Track.Source.CAMERA) == null) {
      // Not in use for nobody, also while LiveKit brings the track back.
      if (!sendsPicture) return withContext(Dispatchers.IO) { picture?.stopCapture() ?: Unit }
      if (!mayPublish) return
      if (!allowed(Manifest.permission.CAMERA)) {
        return hears.refused(CallDevices.Device.CAMERA, CallDevices.Refusal.BLOCKED)
      }
      // LiveKit fails with an Error on a device without one.
      if (signals == null && CameraCapturerUtils.createCameraEnumerator(context).deviceNames.isEmpty()) {
        return hears.refused(CallDevices.Device.CAMERA, CallDevices.Refusal.UNAVAILABLE)
      }
      picture?.takeIf(spoiled::remove)?.let {
        picture = null
        withContext(Dispatchers.IO) {
          it.stop()
          it.dispose()
        }
        // It took a while.
        if (!sendsPicture || !mayPublish) return
      }
      val track = picture ?: createPicture().also {
        picture = it
        hears.ownVideo(it)
      }
      track.start()
      if (!me.publishVideoTrack(track)) {
        track.enabled = false
        return failed("camera", track)
      }
      hears.state("camera published")
    }
    // Only now, so that a camera nobody wants any more is not even opened.
    // Away from the main thread: both may wait for one that is just opening.
    val track = picture
    val on = sendsPicture
    if (on) settle(Track.Source.CAMERA, track, true)
    withContext(Dispatchers.IO) { if (on) track?.startCapture() else track?.stopCapture() }
    if (on) turn()
    settle(Track.Source.CAMERA, track, sendsPicture)
  }

  private val mayPublish get() = room.state != Room.State.RECONNECTING && returning.isEmpty()

  private fun failed(what: String, track: Track) {
    hears.state("$what not published")
    spoiled += track
    scope.launch {
      delay(1000)
      changed.trySend(Unit)
    }
  }

  private fun allowed(permission: String) =
    context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

  // The others are told what is on, and the track is so in any case: it may
  // have gone off and on again since they were.
  private fun settle(source: Track.Source, track: Track?, on: Boolean) {
    room.localParticipant.getTrackPublication(source)?.muted = !on
    track?.enabled = on
  }

  private fun createPicture(): LocalVideoTrack {
    val me = room.localParticipant
    if (signals != null) {
      val size = VideoCaptureParameter(TestPattern.WIDTH, TestPattern.HEIGHT, TestPattern.RATE)
      return me.createVideoTrack("pattern", TestPattern(), LocalVideoTrackOptions(captureParams = size))
    }
    pictureFront = front
    val backdrop = Backdrop(blurs, { SelfieFinder(context) }, { power.currentThermalStatus }) { Log.i("dirac", it) }
    val track = me.createVideoTrack(options = room.videoTrackCaptureDefaults.copy(position = place), videoProcessor = backdrop)
    (track.capturer as? CameraCapturerWithSize)?.cameraEventsDispatchHandler?.registerHandler(lens)
    return track
  }

  // On the camera's own thread.
  private val lens = object : CameraVideoCapturer.CameraEventsHandler {
    private fun gone() {
      scope.launch { if (!closed) hears.refused(CallDevices.Device.CAMERA, CallDevices.Refusal.UNAVAILABLE) }
    }

    override fun onCameraError(what: String?) = gone()
    // Taken by another app.
    override fun onCameraDisconnected() = gone()
    override fun onCameraFreezed(what: String?) {}
    override fun onCameraOpening(name: String?) {}
    override fun onFirstFrameAvailable() {}
    override fun onCameraClosed() {}
  }

  // The front camera or the back one; for one that is off, as it comes on.
  fun setFront(front: Boolean) {
    this.front = front
    if (sendsPicture) turn()
  }

  private fun turn() {
    if (front == pictureFront) return
    val track = picture ?: return
    pictureFront = front
    track.switchCamera(position = place)
  }

  private val place get() = if (front) CameraPosition.FRONT else CameraPosition.BACK

  private suspend fun watch() {
    while (!closed) {
      delay(1000)
      val me = room.localParticipant
      val round = reconnects
      // What a new connection publishes is given its time.
      val missing = if (!publishes || reconnects == 0) 0 else {
        listOf(Track.Source.MICROPHONE to sendsVoice, Track.Source.CAMERA to sendsPicture)
          .count { (source, on) -> on && me.getTrackPublication(source) == null }
      }
      // While LiveKit is at it, pictures can go on without the signalling.
      val signals = engine.client.isConnected || comingBack
      if (signals && missing == 0) answers = -1
      if ((!signals || missing > 0) && whole && comesIn() && whole && round == reconnects) {
        if (closed) return
        if (back.look(signals, missing)) {
          hears.state(if (signals) "came back and does not publish" else "came back without signalling")
          return hears.lost()
        }
      } else {
        back.anew()
      }
      val sent = listOf(Track.Source.MICROPHONE, Track.Source.CAMERA).firstNotNullOfOrNull { me.getTrackPublication(it)?.track }
      val sends = sent?.let { up(it) }
      val receives = if (sends == false) {
        val tracks = room.remoteParticipants.values.flatMap { it.trackPublications.values }
        tracks.firstNotNullOfOrNull { it.track }?.let { up(it) }
      } else null
      if (closed || round != reconnects || !dead.look(sends, receives)) continue
      hears.state("receives and does not send")
      return hears.lost()
    }
  }

  // LiveKit's room does not tell its own state while it takes a connection up again.
  private val engine by lazy {
    val field = Room::class.java.getDeclaredField("engine")
    field.isAccessible = true
    field.get(room) as RTCEngine
  }

  private val whole get() = engine.connectionState == ConnectionState.CONNECTED

  // LiveKit has its try to come back under way, of which publishing is the last step.
  private val tries by lazy { RTCEngine::class.java.getDeclaredField("reconnectingJob").apply { isAccessible = true } }
  private val comingBack get() = (tries.get(engine) as Job?)?.isActive == true

  // Whether the server is there now, also while nobody sends anything: it answers
  // on the way in every 2.5 s at least. That one's state lags behind by seconds.
  private suspend fun comesIn(): Boolean {
    val told = CompletableDeferred<RTCStatsReport>()
    room.getSubscriberRTCStats { told.complete(it) }
    val stats = withTimeoutOrNull(1000) { told.await() } ?: return false
    val now = stats.statsMap.values.filter { it.type == "candidate-pair" }
      .sumOf { (it.members["responsesReceived"] as? Number)?.toLong() ?: 0 }
    if (answers in 0 until now) answeredAt = SystemClock.elapsedRealtime()
    answers = now
    return SystemClock.elapsedRealtime() - answeredAt < ANSWERED_MS
  }

  // Whether the connection the track goes over is up; null when it does not say.
  private suspend fun up(track: Track): Boolean? =
    withTimeoutOrNull(1000) { track.getRTCStats() }?.let(::up)

  private fun up(stats: RTCStatsReport): Boolean? {
    val state = stats.statsMap.values.firstOrNull { it.type == "transport" }?.members?.get("iceState") ?: return null
    return state == "connected" || state == "completed"
  }

  // Waits until the track is sent, 3 s at most.
  private suspend fun flowing(track: Track) = withTimeoutOrNull(3000) {
    while (track.getRTCStats()?.statsMap.orEmpty().values.none {
        it.type == "outbound-rtp" && ((it.members["packetsSent"] as? Number)?.toLong() ?: 0) > 0
      }) delay(20)
  }

  private fun heard(event: RoomEvent) {
    when (event) {
      is RoomEvent.Reconnecting -> {
        hears.state("reconnecting")
        reconnects += 1
        dead.anew()
        // LiveKit counts its tries anew each time. Somebody else's server that
        // keeps taking the connection back only to drop it is left to the
        // backend, whose pauses grow.
        val now = SystemClock.elapsedRealtime()
        interrupted.removeAll { it < now - INTERRUPTED_MS }
        interrupted += now
        if (!publishes && interrupted.size > INTERRUPTIONS && !closed) hears.lost()
      }
      is RoomEvent.Reconnected -> {
        hears.state("reconnected")
        // The network is back, for the other connections too.
        hears.connected()
        changed.trySend(Unit)
      }
      // One that is muted is not published anew by LiveKit.
      is RoomEvent.TrackUnpublished ->
        if (event.participant === room.localParticipant && room.state == Room.State.RECONNECTING && !event.publication.muted) {
          returning += event.publication.source
        }
      is RoomEvent.TrackPublished ->
        if (event.participant === room.localParticipant) returned(event.publication.source)
      is RoomEvent.TrackPublicationFailed -> {
        spoiled += event.track
        when {
          event.track === voice -> returned(Track.Source.MICROPHONE)
          event.track === picture -> returned(Track.Source.CAMERA)
        }
      }
      is RoomEvent.Disconnected -> {
        hears.state("disconnected: ${event.reason}")
        if (!closed) hears.lost()
      }
      is RoomEvent.TrackSubscribed -> {
        val from = event.participant.identity?.value
        val track = event.track
        if (from != null && track is RemoteAudioTrack) signals?.listen(from, track)
        if (from != null && track is RemoteVideoTrack) signals?.watch(from, track)
        admit(event.participant)
      }
      is RoomEvent.TrackUnsubscribed ->
        if (event.track is RemoteVideoTrack) {
          event.participant.identity?.let { hears.video(it.value, event.publications.share, null) }
        }
      is RoomEvent.TrackE2EEStateEvent ->
        if (event.participant is RemoteParticipant) {
          hears.state("${event.track.kind} of ${event.participant.identity?.value}: ${event.state}")
        }
      else -> {}
    }
    hears.changed()
  }

  val speaks get() = room.localParticipant.isSpeaking

  // What somebody has on, by any of the names; null while they are not here.
  fun seen(names: List<String>): Seen? {
    val who = room.remoteParticipants.values.firstOrNull {
      val name = it.identity?.value
      name in names && name in peers
    } ?: return null
    fun on(source: Track.Source) = who.getTrackPublication(source)?.muted == false
    return Seen(on(Track.Source.MICROPHONE), on(Track.Source.CAMERA), on(Track.Source.SCREEN_SHARE), who.isSpeaking)
  }

  fun volumesChanged() = admitAll()

  private fun returned(source: Track.Source) {
    if (!returning.remove(source)) return
    hears.state("${source.name.lowercase()} came back")
    changed.trySend(Unit)
  }

  // Who the backend counts in the call: nobody else is heard or seen.
  fun setPeers(identities: Set<String>) {
    peers = identities
    admitAll()
  }

  // How large each picture is on the screen, by its `id`; the others are not fetched.
  // Nothing said: all are.
  fun setShown(shown: Map<String, Track.Dimensions>?) {
    if (shown == this.shown) return
    this.shown = shown
    for (participant in room.remoteParticipants.values) {
      for (publication in participant.trackPublications.values) fetch(participant, publication)
    }
  }

  // Tells nobody of a picture: who hears of one says what is shown.
  private fun fetch(participant: RemoteParticipant, publication: TrackPublication) {
    if (publication !is RemoteTrackPublication || publication.track !is RemoteVideoTrack) return
    val identity = participant.identity?.value ?: return
    val size = shown?.get(Picture(identity, publication.share).id)
    publication.setEnabled(shown == null || size != null)
    if (size != null) publication.setVideoDimensions(size)
  }

  private fun admitAll() {
    for (participant in room.remoteParticipants.values) admit(participant)
  }

  private val TrackPublication.share get() = source == Track.Source.SCREEN_SHARE

  private fun admit(participant: RemoteParticipant) {
    val identity = participant.identity?.value ?: return
    for (publication in participant.trackPublications.values) {
      val track = publication.track ?: continue
      // A stream nobody encrypted is nobody's in an encrypted call.
      val counts = identity in peers && (publication.encryptionType.name == "GCM") == (keys != null)
      if (track is RemoteAudioTrack) track.setVolume(if (counts && plays) volume(identity) else 0.0)
      if (track is RemoteVideoTrack) {
        hears.video(identity, publication.share, if (counts) track else null)
        fetch(participant, publication)
      }
    }
  }

  // Tracks that are published encrypt with the key of this number from now on.
  // LiveKit offers no way: its manager gives a cryptor its number once.
  fun useKey(index: Int) {
    val manager = room.e2eeManager ?: return
    for ((track, cryptor) in cryptors(manager)) {
      if (track.second == room.localParticipant.identity) cryptor.keyIndex = index
    }
  }

  @Suppress("UNCHECKED_CAST")
  private fun cryptors(manager: E2EEManager): Map<Pair<String, Participant.Identity>, FrameCryptor> {
    val field = E2EEManager::class.java.getDeclaredField("frameCryptors")
    field.isAccessible = true
    return HashMap(field.get(manager) as Map<Pair<String, Participant.Identity>, FrameCryptor>)
  }

  fun close() {
    if (closed) return
    closed = true
    changed.close()
    // Also what was never published.
    voice?.let {
      it.stop()
      it.stopPrewarm()
    }
    picture?.stop()
    room.release()
  }

  companion object {
    // One each: what a connection asked for is a name only to itself.
    private fun elsewhere() = Elsewhere(isPublic = OwnCallNative::isPublic)

    // For the test: whether this device by its name is refused, on Android
    // and with the backend's own rule.
    fun refusesPrivate() = try {
      elsewhere().checked("localhost")
      false
    } catch (error: UnknownHostException) {
      !OwnCallNative.isPublic(byteArrayOf(10, 0, 0, 1)) && OwnCallNative.isPublic(byteArrayOf(8, 8, 8, 8))
    }

    // Longer than a tunnel lasts for the own one, which the call hangs on.
    private const val OWN_TRIES = 50
    private const val TRIES = 10
    private const val INTERRUPTIONS = 10
    private const val INTERRUPTED_MS = 600_000L

    // Less than HalfBack waits: one last answer does not make a connection whole.
    private const val ANSWERED_MS = 3_000L
  }
}
