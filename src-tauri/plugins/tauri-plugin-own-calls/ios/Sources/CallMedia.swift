import AVFoundation
import LiveKit

/// One connection to a media server. A connection that is lost for good is not
/// used again: the backend says when the next one is due.
///
/// LiveKit 2.21 puts the encryption on a track only after it has begun to send
/// it. What keeps everything else than silence and black from leaving until
/// then is the `Gate`, whatever LiveKit or the server does; muted, as each
/// track is published, is what the others are shown. When LiveKit joins anew
/// it takes back and publishes again whatever is published by then, at the
/// same moment as this would. So all is taken back before that, and there is
/// nothing for it to do. A track that was published once is not used again:
/// WebRTC records nothing for it any more.
@MainActor
final class CallMedia: NSObject {
    @MainActor
    protocol Hears: AnyObject {
        /// Somebody came, went, speaks, or has something else on.
        func changed()
        func connected(_ server: UInt32)
        func lost(_ server: UInt32)
        /// A picture came or went, by its `id`: `camera:` or `share:` and the
        /// name here, or `OwnCall.own`.
        func video(_ server: UInt32, _ id: String, _ track: Track?)
        func refused(_ device: CallDevices.Device, _ why: CallDevices.Refusal)
        func volume(of identity: String) -> Double
    }

    /// What somebody has on.
    struct Seen { let microphone, camera, share, speaks: Bool }

    /// Whether made-up sound and pictures take the place of the microphone and
    /// the camera: in the simulator, for tests that ask for it.
    static var pretends: Bool { TestSignals.shared != nil }

    let server: UInt32
    private let keys: CallKeys?
    private let publishes: Bool
    /// The call can be over while something is under way here.
    private weak var hears: Hears?
    private var gate: Gate!
    private var pictureGate: PictureGate!
    private var room: Room!
    private var peers: Set<String> = []
    private var shown: [String: Dimensions] = [:]
    private var sendsVoice = false
    private var sendsPicture = false
    private var plays = true
    private var front: Bool
    private var pictureFront = true
    private var voice: LocalAudioTrack?
    private var picture: LocalVideoTrack?
    /// How often LiveKit joined anew: what was on its way to be published
    /// before is not used.
    private var turn = 0
    private var cameraFailures = 0
    private var halfBack = HalfBack()
    private var watching: Task<Void, Never>?
    /// What was published before LiveKit joins anew being taken back.
    private var withdrawing: Task<Void, Never>?
    private var closed = false
    private let changes: AsyncStream<Void>
    private let change: AsyncStream<Void>.Continuation
    private var sending: Task<Void, Never>?
    private lazy var ears = Ears(self)

    init(server: UInt32, keys: CallKeys?, publishes: Bool, front: Bool, hears: Hears) {
        self.server = server
        self.keys = keys
        self.publishes = publishes
        self.front = front
        self.hears = hears
        (changes, change) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        super.init()
        room = Room(
            delegate: ears,
            connectOptions: ConnectOptions(reconnectAttempts: publishes ? Self.ownTries : Self.tries, reconnectMaxDelay: 1.2),
            roomOptions: RoomOptions(
                defaultVideoPublishOptions: VideoPublishOptions(simulcast: true),
                // Off the screen the camera is off by `CallDevices` already.
                suspendLocalVideoTracksInBackground: false,
                // Not `EncryptionOptions`, which encrypts data too: others' clients do not.
                e2eeOptions: keys.map { E2EEOptions(keyProvider: $0.provider) },
                // As on Android, until it is known to be sound against older servers too.
                singlePeerConnection: false
            )
        )
        // LiveKit's own list, at that moment: it takes note of nothing earlier.
        gate = Gate(encrypted: keys != nil) { [weak room = self.room] kind in
            guard let room else { return [] }
            let of: Track.Kind = kind == .voice ? .audio : .video
            return room.localParticipant.trackPublications.values.filter { $0.kind == of }
        }
        pictureGate = PictureGate(gate)
        if publishes { VoiceGate.shared.set(gate) }
    }

    private func state(_ what: String) { log("media \(server) \(what)") }

    func connect(_ url: String, _ token: String) {
        Task {
            guard !closed else { return }
            do {
                try await room.connect(url: url, token: token)
                // Hung up meanwhile: `close` found nothing to leave yet.
                guard !closed else { return await room.disconnect() }
                if publishes, let identity = room.localParticipant.identity { keys?.setIdentity(identity.stringValue) }
                state("connected")
                hears?.connected(server)
                hears?.changed()
                if publishes {
                    sending = Task { [weak self] in await self?.send() }
                    watching = Task { [weak self] in
                        while !Task.isCancelled {
                            try? await Task.sleep(nanoseconds: 1_000_000_000)
                            self?.watch()
                        }
                    }
                }
            } catch {
                guard !closed else { return }
                // Without its text, which can name the address with the token.
                state("not connected: \((error as? LiveKitError)?.type.rawValue ?? -1)")
                hears?.lost(server)
            }
        }
    }

    /// Whether what is on reaches the server at all.
    private func watch() {
        guard !closed else { return }
        guard connected else { return halfBack.anew() }
        let missing = (sendsVoice && published(.microphone) == nil ? 1 : 0)
            + (sendsPicture && published(.camera) == nil ? 1 : 0)
        guard halfBack.look(missing: missing) else { return }
        state("is given up: nothing can be published")
        hears?.lost(server)
    }

    var connected: Bool { room.connectionState == .connected }
    var speaks: Bool { room.localParticipant.isSpeaking }

    // MARK: - What this device sends

    /// What the user has on and off now.
    func setDevices(microphone: Bool, camera: Bool, plays: Bool) {
        sendsVoice = microphone
        sendsPicture = camera
        // At once, whatever `send` is busy with.
        gate.turn(.voice, microphone)
        gate.turn(.picture, camera)
        if plays != self.plays {
            self.plays = plays
            admitAll()
        }
        change.yield()
    }

    /// The front camera or the back one; for one that is off, as it comes on.
    func setFront(_ front: Bool) {
        self.front = front
        change.yield()
    }

    /// One after the other: what is asked for meanwhile is seen in the next round.
    private func send() async {
        change.yield()
        for await _ in changes {
            await withdrawing?.value
            guard !closed else { return }
            await microphone()
            await camera()
        }
    }

    private func microphone() async {
        do {
            if published(.microphone) == nil {
                guard sendsVoice, connected else { return }
                if let voice { await letGo(voice) }
                let track = await LocalAudioTrack.createTrack()
                voice = track
                let turn = turn
                do {
                    if !TestSignals.ungated { try await track.mute() }
                    let publication = try await room.localParticipant.publish(audioTrack: track)
                    if turn != self.turn { return await takeBack(publication) }
                } catch {
                    await letGo(track)
                    throw error
                }
                state("microphone published")
            }
            guard let voice else { return }
            if sendsVoice, isSecured(.microphone) { try await voice.unmute() } else { try await voice.mute() }
        } catch { failed("microphone", error) }
    }

    private func camera() async {
        do {
            if published(.camera) == nil {
                guard sendsPicture, connected else { return }
                if let picture { await letGo(picture) }
                guard let track = try await ownPicture() else { return hears?.refused(.camera, .unavailable) ?? () }
                let turn = turn
                do {
                    if !TestSignals.ungated { try await track.mute() }
                    let publication = try await room.localParticipant.publish(videoTrack: track)
                    // Turned off meanwhile: muted already, it would go on taking pictures.
                    if turn != self.turn || !sendsPicture { return await takeBack(publication) }
                } catch {
                    await letGo(track)
                    throw error
                }
                state("camera published")
                cameraFailures = 0
            }
            guard let picture else { return }
            if sendsPicture, front != pictureFront, let camera = picture.capturer as? CameraCapturer {
                let front = front
                _ = try await camera.set(cameraPosition: front ? .front : .back)
                pictureFront = front
            }
            if sendsPicture, isSecured(.camera) {
                try await picture.unmute()
            } else if !sendsPicture {
                try await picture.mute()
            }
        } catch {
            cameraFailures += 1
            // The connection is at fault where a microphone cannot be published either.
            if cameraFailures >= 3, !sendsVoice || published(.microphone) != nil {
                cameraFailures = 0
                hears?.refused(.camera, .unavailable)
            }
            failed("camera", error)
        }
    }

    private func ownPicture() async throws -> LocalVideoTrack? {
        let track: LocalVideoTrack
        if let signals = TestSignals.shared {
            track = await signals.picture()
        } else {
            guard try await !CameraCapturer.captureDevices().isEmpty else { return nil }
            pictureFront = front
            track = await LocalVideoTrack.createCameraTrack(
                options: CameraCaptureOptions(position: front ? .front : .back)
            )
        }
        track.processor = pictureGate
        picture = track
        hears?.video(server, OwnCall.own, track)
        return track
    }

    private func published(_ source: Track.Source) -> TrackPublication? {
        room.localParticipant.trackPublications.values.first { $0.source == source }
    }

    /// Whether what is published there may be more than silence.
    private func isSecured(_ source: Track.Source) -> Bool {
        guard let one = published(source) else { return false }
        return gate.isSecured(one) || TestSignals.ungated
    }

    private func failed(_ what: String, _ error: Error) {
        guard !closed else { return }
        state("\(what) failed: \((error as? LiveKitError)?.type.rawValue ?? -1)")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.change.yield() }
    }

    // MARK: - The others

    /// What somebody has on, by any of the names; nil while they are not here.
    func seen(_ names: [String]) -> Seen? {
        let who = room.remoteParticipants.values.first {
            let name = $0.identity?.stringValue ?? ""
            return names.contains(name) && peers.contains(name)
        }
        guard let who else { return nil }
        func on(_ source: Track.Source) -> Bool {
            who.trackPublications.values.contains { $0.source == source && !$0.isMuted }
        }
        return Seen(
            microphone: on(.microphone), camera: on(.camera), share: on(.screenShareVideo), speaks: who.isSpeaking
        )
    }

    /// Who the backend counts in the call: nobody else is heard or seen.
    func setPeers(_ identities: Set<String>) {
        peers = identities
        admitAll()
    }

    /// How large each picture is on the screen, by its `id`; the others are
    /// not fetched.
    func setShown(_ shown: [String: Dimensions]) {
        guard shown != self.shown else { return }
        self.shown = shown
        for participant in room.remoteParticipants.values {
            for publication in participant.trackPublications.values { fetch(participant, publication) }
        }
    }

    private func id(_ identity: String, _ publication: TrackPublication) -> String {
        (publication.source == .screenShareVideo ? "share:" : "camera:") + identity
    }

    private func fetch(_ participant: RemoteParticipant, _ publication: TrackPublication) {
        guard let publication = publication as? RemoteTrackPublication, publication.track is RemoteVideoTrack,
              let identity = participant.identity?.stringValue else { return }
        let size = shown[id(identity, publication)]
        Task {
            if let size { try? await publication.set(preferredDimensions: size) }
            try? await publication.set(enabled: size != nil)
        }
    }

    func admitAll() { room.remoteParticipants.values.forEach(admit) }

    private func admit(_ participant: RemoteParticipant) {
        guard let identity = participant.identity?.stringValue else { return }
        for publication in participant.trackPublications.values {
            // A stream nobody encrypted is nobody's in an encrypted call.
            let counts = peers.contains(identity) && (publication.encryptionType == .gcm) == (keys != nil)
            if let track = publication.track as? RemoteAudioTrack {
                track.volume = counts && plays ? hears?.volume(of: identity) ?? 0 : 0
            }
            if let track = publication.track as? RemoteVideoTrack {
                hears?.video(server, id(identity, publication), counts ? track : nil)
                fetch(participant, publication)
            }
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        // Silent and dark at once; the rest takes the time it takes.
        gate.close()
        change.finish()
        sending?.cancel()
        watching?.cancel()
        let (room, voice, picture, pictureGate) = (room!, voice, picture, pictureGate)
        Task { await room.disconnect() }
        // Also what was never published.
        Task { try? await voice?.stop() }
        Task {
            try? await picture?.stop()
            // The track holds it weakly, and must have it to its last picture.
            withExtendedLifetime(pictureGate) {}
        }
    }

    // MARK: - What LiveKit tells

    fileprivate func joinsAnew() {
        guard !closed else { return }
        state("joins anew")
        turn += 1
        let before = withdrawing
        withdrawing = Task {
            await before?.value
            await withdraw()
        }
    }

    private func withdraw() async {
        for publication in room.localParticipant.trackPublications.values.compactMap({ $0 as? LocalTrackPublication }) {
            let track = publication.track
            // Fails where the connection is gone already, once LiveKit has forgotten it.
            try? await room.localParticipant.unpublish(publication: publication)
            if let track { await letGo(track) }
        }
    }

    /// Of a connection that is no more by now.
    private func takeBack(_ publication: LocalTrackPublication) async {
        let track = publication.track
        try? await room.localParticipant.unpublish(publication: publication)
        if let track { await letGo(track) }
        change.yield()
    }

    /// The server takes this device to another room of its own, and LiveKit
    /// publishes all again there. No call of ours asks for that: the backend
    /// connects anew.
    fileprivate func movedAway() {
        guard !closed else { return }
        state("was moved by the server")
        hears?.lost(server)
    }

    /// Another track takes its place, and one's own picture stays until that one's is there.
    private func letGo(_ track: Track) async {
        if track === voice { voice = nil }
        if track === picture { picture = nil }
        try? await track.stop()
    }

    fileprivate func moved(to connection: ConnectionState) {
        guard !closed else { return }
        state("is \(connection)")
        // The network is back, for the other connections too.
        if connection == .connected { hears?.connected(server) } else { halfBack.anew() }
        if connection == .disconnected { return hears?.lost(server) ?? () }
        if connection == .connected, let before = withdrawing {
            // LiveKit looks for what to publish again at this very moment.
            withdrawing = Task {
                await before.value
                try? await Task.sleep(nanoseconds: 150_000_000)
            }
        }
        change.yield()
        hears?.changed()
    }

    fileprivate func secured(_ publication: TrackPublication, _ state: E2EEState) {
        guard publication is LocalTrackPublication else {
            return self.state("\(publication.kind) of somebody: \(state.toString())")
        }
        self.state("own \(publication.source) encryption: \(state.toString())")
        gate.secure(publication, state == .ok)
        change.yield()
    }

    fileprivate func subscribed(_ participant: RemoteParticipant, _ publication: RemoteTrackPublication) {
        if let identity = participant.identity?.stringValue, let signals = TestSignals.shared {
            if let track = publication.track as? RemoteAudioTrack { signals.listen(identity, track) }
            if let track = publication.track as? RemoteVideoTrack { signals.watch(identity, track) }
        }
        admit(participant)
        hears?.changed()
    }

    fileprivate func unsubscribed(_ participant: RemoteParticipant, _ publication: RemoteTrackPublication) {
        if publication.kind == .video, let identity = participant.identity?.stringValue {
            hears?.video(server, id(identity, publication), nil)
        }
        hears?.changed()
    }

    fileprivate func otherwise() {
        guard !closed else { return }
        change.yield()
        hears?.changed()
    }

    /// Longer than a tunnel lasts for the own one, which the call hangs on.
    private static let ownTries = 50
    private static let tries = 10
}

/// LiveKit calls on threads of its own; the call lives on the main one.
private final class Ears: NSObject, RoomDelegate, @unchecked Sendable {
    private weak var media: CallMedia?

    init(_ media: CallMedia) { self.media = media }

    private func tell(_ act: @escaping @MainActor (CallMedia) -> Void) {
        let media = media
        DispatchQueue.main.async { MainActor.assumeIsolated { if let media { act(media) } } }
    }

    func room(_: Room, didUpdateConnectionState connectionState: ConnectionState, from _: ConnectionState) {
        tell { $0.moved(to: connectionState) }
    }

    func room(_: Room, didStartReconnectWithMode mode: ReconnectMode) { anew(mode) }

    func room(_: Room, didUpdateReconnectMode mode: ReconnectMode) { anew(mode) }

    private func anew(_ mode: ReconnectMode) {
        if mode == .full { tell { $0.joinsAnew() } }
    }

    func room(_: Room, didMoveToRoomNamed _: String) { tell { $0.movedAway() } }
    func room(_: Room, participantDidConnect _: RemoteParticipant) { tell { $0.otherwise() } }
    func room(_: Room, participantDidDisconnect _: RemoteParticipant) { tell { $0.otherwise() } }
    func room(_: Room, didUpdateSpeakingParticipants _: [Participant]) { tell { $0.otherwise() } }
    func room(_: Room, participant _: RemoteParticipant, didPublishTrack _: RemoteTrackPublication) { tell { $0.otherwise() } }
    func room(_: Room, participant _: LocalParticipant, didUnpublishTrack _: LocalTrackPublication) { tell { $0.otherwise() } }
    func room(_: Room, participant _: Participant, trackPublication _: TrackPublication, didUpdateIsMuted _: Bool) {
        tell { $0.otherwise() }
    }

    func room(_: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        // LiveKit starts it at full volume: nobody is heard before it is known who counts.
        (publication.track as? RemoteAudioTrack)?.volume = 0
        tell { $0.subscribed(participant, publication) }
    }

    func room(_: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        tell { $0.unsubscribed(participant, publication) }
    }

    func room(_: Room, trackPublication: TrackPublication, didUpdateE2EEState state: E2EEState) {
        tell { $0.secured(trackPublication, state) }
    }
}
