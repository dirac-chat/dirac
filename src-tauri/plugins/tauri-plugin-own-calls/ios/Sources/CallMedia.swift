import AVFoundation
import LiveKit

/// One connection to a media server. A connection that is lost for good is not
/// used again: the backend says when the next one is due.
///
/// Whatever it sends is encrypted from the moment WebRTC has a sender for it,
/// before any offer, whoever publishes and whatever the server says: that is
/// Dirac's change to LiveKit (`livekit.patch`), which also has no server unmute
/// anything. Only what the user has on gets that far (`Gate`).
///
/// When LiveKit joins anew, all is taken back and published again here, with new
/// tracks: WebRTC records nothing any more for one that was published once.
/// LiveKit would do that as well, by itself and with the old ones; that is taken
/// out of it, too.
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
        /// Something of this device reached the server.
        func gotOut()
        /// Whether a connection that was torn before that is given up for a new one.
        func givesUp() -> Bool
        /// Whether one is given up whose server has something otherwise than the user.
        func quarrels() -> Bool
        /// All that is on has got out.
        func allGotOut()
        /// Whether one is given up on which something that is on never got out.
        func leavesStuck() -> Bool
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
    private let gate = Gate()
    private let pictureGate: PictureGate
    private var room: Room!
    /// Nil until that is known.
    private var peers: Set<String>?
    private var shown: [String: Dimensions] = [:]
    /// What the server is told of each picture of the others.
    private let asks = InTurn<ObjectIdentifier>()
    /// Whether each was wanted when that was last told, for the log.
    private var wanted: [ObjectIdentifier: Bool] = [:]
    /// Those it could not be told of; one line for each, however often it is tried.
    private var untold: Set<ObjectIdentifier> = []
    private var sendsVoice = false
    private var sendsPicture = false
    private var plays = true
    private var front: Bool
    private var pictureFront = true
    private var voice: LocalAudioTrack?
    private var picture: LocalVideoTrack?
    /// What the two were published as.
    private var listed: [LocalTrackPublication] = []
    /// How often LiveKit joined anew: what was on its way to be published
    /// before is not used.
    private var turn = 0
    private var cameraFailures = 0
    /// LiveKit takes a torn line up again, and calls itself connected all the
    /// while. What is published meanwhile only waits.
    private var resumes = false
    /// Whether the server could be told anything when that was last looked at.
    private var signals = false
    /// Whether something told to the server may not have reached it.
    private var lost = false
    /// Whether this connection was given anything to send, and what of it ever
    /// got out: only then did its media come up.
    private var tried = false
    private var sent = false
    /// What of it gets out since LiveKit last joined.
    private var out: Set<Gate.Kind> = []
    private var told: [Gate.Kind: Told] = [.voice: Told(), .picture: Told()]
    private var following: Task<Void, Never>?
    /// The camera being turned round: it starts anew for that.
    private var turning: Task<Void, Error>?
    /// How often in a row the microphone gave nothing at all.
    private var silences = 0
    private var halfBack = HalfBack()
    private var stuck = Stuck()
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
        pictureGate = PictureGate(gate)
        (changes, change) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        super.init()
        assert(E2EEManager.encryptsBeforeOffer)
        room = Room(
            delegate: ears,
            connectOptions: ConnectOptions(reconnectAttempts: publishes ? Self.ownTries : Self.tries, reconnectMaxDelay: 1.2),
            roomOptions: RoomOptions(
                defaultVideoPublishOptions: VideoPublishOptions(simulcast: true),
                // Off the screen the camera is off by `CallDevices` already.
                suspendLocalVideoTracksInBackground: false,
                // Not `EncryptionOptions`, which encrypts data too: others' clients do not.
                e2eeOptions: TestSignals.plain ? nil : keys.map { E2EEOptions(keyProvider: $0.provider) },
                // As on Android, until it is known to be sound against older servers too.
                singlePeerConnection: false
            )
        )
        if publishes { VoiceGate.shared.one.enter(gate) }
    }

    fileprivate func state(_ what: String) { log("media \(server) \(what)") }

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
                    room.e2eeManager?.senderStateDidChange = { [weak self] kind, state in
                        Task { @MainActor in
                            // It has something to encrypt once the line to the server is there.
                            if state == .ok { self?.gotOut(kind == .audio ? .voice : .picture) }
                            self?.state("own \(kind == .audio ? "sound" : "picture") encryption: \(state.toString())")
                        }
                    }
                    sending = Task { [weak self] in await self?.send() }
                    following = Task { [weak self] in
                        while !Task.isCancelled {
                            try? await Task.sleep(nanoseconds: 250_000_000)
                            self?.follow()
                        }
                    }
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
        darken()
        // And the other way round: something came between, and LiveKit does not always tell.
        let dark = picture.map { $0.isMuted || $0.capturer.captureState == .stopped } ?? false
        if isPublished(voice), voice?.isMuted == sendsVoice { change.yield() }
        if sendsPicture && dark || !sendsPicture && isPublished(picture) && !dark { change.yield() }
        // One that gives nothing is no fault of the way out.
        var waiting: Set<Gate.Kind> = []
        if sendsVoice, !out.contains(.voice), VoiceGate.shared.gave(within: 10) { waiting.insert(.voice) }
        if sendsPicture, !out.contains(.picture), PictureGate.gave(within: 10) { waiting.insert(.picture) }
        let before = isStuck
        stuck.look(waiting, whole: ready)
        if (sendsVoice || sendsPicture) && getsOut { hears?.allGotOut() }
        if isStuck != before { state(isStuck ? "does not get out what is on" : "gets out what is on, or it is off") }
        hears?.changed()
        if room.isSignalled != signals {
            signals.toggle()
            state(signals ? "can be told things" : "cannot be told anything")
            change.yield()
        }
        if lost { change.yield() }
        guard connected, !resumes else { return halfBack.anew() }
        // One that gives no sound says nothing of the connection.
        let missing = (sendsVoice && !isPublished(voice) && VoiceGate.shared.gave(within: 10) ? 1 : 0)
            + (sendsPicture && !isPublished(picture) ? 1 : 0)
        let inPart = halfBack.look(signals: signals, missing: missing)
        guard inPart || stuck.isForGood else { return }
        // Where a new one helped no more than the last, that is kept for a while: the others are
        // heard on it.
        if signals, hears?.leavesStuck() != true {
            state("is kept for now, though what is on does not get out")
            halfBack.anew()
            return stuck.isKept()
        }
        state(inPart ? "is given up: it came back only in part" : "is given up: what is on never got out")
        hears?.lost(server)
    }

    var connected: Bool { room.connectionState == .connected }
    /// Whether the line is there, and LiveKit not at taking it up again.
    var ready: Bool { connected && !resumes && room.isSignalled }

    /// Whether all that the user has on gets out.
    var getsOut: Bool { getsOut(.voice, sendsVoice, voice) && getsOut(.picture, sendsPicture, picture) }

    /// Whether anything that the user has on has got out since LiveKit last joined. It
    /// is encrypted, and so counts, only once the way out stands.
    var getsSomethingOut: Bool { sendsVoice && out.contains(.voice) || sendsPicture && out.contains(.picture) }

    /// Whether something has been on for a while without ever getting out on this connection.
    var isStuck: Bool { stuck.on }

    private func getsOut(_ kind: Gate.Kind, _ on: Bool, _ track: Track?) -> Bool {
        !on || isPublished(track) && track?.isMuted == false && out.contains(kind)
            && publication(of: track)?.isMutedAtServer != true
    }

    /// Told as often as it is, the server still has something as off that the user
    /// has on. What is off holds nothing back, whatever the server has.
    var stubborn: Bool {
        sendsVoice && told[.voice]?.stubborn == true || sendsPicture && told[.picture]?.stubborn == true
    }

    /// Sees to it that the server has both as the user has them now. What is off
    /// is silent and dark here in any case.
    private func follow() {
        guard !closed else { return }
        let before = stubborn
        for (kind, on, track) in [(Gate.Kind.voice, sendsVoice, voice as Track?), (.picture, sendsPicture, picture)] {
            let mine = publication(of: track)
            // As long as it has said nothing of it, there is nothing to correct.
            let differs = mine?.isMutedAtServer == on
            switch told[kind]?.look(signals: ready, on: on, differs: differs) {
            case .tellAgain where mine != nil:
                state("tells the server again: \(kind == .voice ? "microphone" : "camera") \(on ? "on" : "off")")
                Task { [weak self] in
                    // The user can have changed it since.
                    guard let self, on == (kind == .voice ? sendsVoice : sendsPicture) else { return }
                    try? await mine?.tellServer(muted: !on)
                }
                change.yield()
            case .giveUp where hears?.quarrels() == true:
                state("is given up: the server has something otherwise")
                hears?.lost(server)
                return
            default: break
            }
        }
        if stubborn != before { hears?.changed() }
    }

    private func gotOut(_ kind: Gate.Kind) {
        guard !closed else { return }
        sent = true
        out.insert(kind)
        stuck.ends(kind)
        hears?.gotOut()
        hears?.changed()
    }
    var speaks: Bool { room.localParticipant.isSpeaking }

    // MARK: - What this device sends

    /// What the user has on and off now.
    func setDevices(microphone: Bool, camera: Bool, plays: Bool) {
        sendsVoice = microphone
        sendsPicture = camera
        // At once, whatever `send` is busy with.
        gate.turn(.voice, microphone)
        gate.turn(.picture, camera)
        if !microphone {
            silences = 0
            stuck.ends(.voice)
        }
        if !camera {
            cameraFailures = 0
            stuck.ends(.picture)
            darken()
        }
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
            clear()
            guard !closed else { return }
            if lost { tellAgain() }
            await microphone()
            await camera()
        }
    }

    private func microphone() async {
        do {
            if !isPublished(voice) {
                guard sendsVoice, ready else { return }
                if let voice { await letGo(voice) }
                let track = await LocalAudioTrack.createTrack()
                voice = track
                let turn = turn
                do {
                    tried = true
                    let publication = try await room.localParticipant.publish(audioTrack: track)
                    listed.append(publication)
                    if keys == nil { gotOut(.voice) }
                    if turn != self.turn { return await takeBack(publication) }
                } catch {
                    await letGo(track)
                    throw error
                }
                state("microphone published")
                silences = 0
            }
            guard let voice else { return }
            if sendsVoice { try await voice.unmute() } else { try await voice.mute() }
        } catch {
            if !closed, sendsVoice {
                let type = (error as? LiveKitError)?.type
                let silent = type == .timedOut || type == .audioEngine
                silences = silent && !VoiceGate.shared.gave(within: 10) ? silences + 1 : 0
                if silences >= 3 {
                    silences = 0
                    hears?.refused(.microphone, .unavailable)
                }
            }
            failed("microphone", error)
        }
    }

    private func camera() async {
        do {
            if !isPublished(picture) {
                guard sendsPicture, ready else { return }
                if let picture { await letGo(picture) }
                guard let track = try await ownPicture() else { return hears?.refused(.camera, .unavailable) ?? () }
                let turn = turn
                do {
                    tried = true
                    let publication = try await room.localParticipant.publish(videoTrack: track)
                    listed.append(publication)
                    if keys == nil { gotOut(.picture) }
                    // Turned off meanwhile, which the server was not told.
                    if turn != self.turn || !sendsPicture || track.isMuted { return await takeBack(publication) }
                } catch {
                    await letGo(track)
                    throw error
                }
                state("camera published")
                cameraFailures = 0
            }
            guard let picture, let listed = publication(of: picture) else { return }
            guard sendsPicture else { return try await picture.mute() }
            if front != pictureFront, let camera = picture.capturer as? CameraCapturer {
                // Off it would start to turn round, and once more to come on.
                if picture.isMuted { return await takeBack(listed) }
                let front = front
                let turning = Task { _ = try await camera.set(cameraPosition: front ? .front : .back) }
                self.turning = turning
                defer { self.turning = nil }
                try await turning.value
                pictureFront = front
            }
            guard sendsPicture else { return try await picture.mute() }
            try await picture.unmute()
            // `darken` came between.
            if sendsPicture, picture.capturer.captureState == .stopped { await takeBack(listed) }
        } catch {
            // LiveKit takes a camera that failed to start for one that runs.
            if let listed = publication(of: picture) { await unpublish(listed) }
            if !closed, sendsPicture {
                cameraFailures += 1
                // The connection is at fault where a microphone cannot be published either.
                if cameraFailures >= 3, !sendsVoice || isPublished(voice) {
                    cameraFailures = 0
                    hears?.refused(.camera, .unavailable)
                }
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
            // Beside another app on an iPad the system turns a camera off, but for an
            // app that calls and asks for this before it starts.
            if let camera = track.capturer as? CameraCapturer {
                let goesOn = camera.isMultitaskingAccessSupported
                if goesOn { camera.isMultitaskingAccessEnabled = true }
                state("the camera \(goesOn ? "goes on" : "stops") beside another app")
            }
        }
        pictureGate.guards(track)
        picture = track
        hears?.video(server, OwnCall.own, track)
        return track
    }

    /// The camera itself goes off with what it sends, whatever `send` is busy
    /// with. LiveKit can be about to turn it on just then, so `watch` looks
    /// again.
    private func darken() {
        guard !sendsPicture, let picture, turning != nil || picture.capturer.captureState == .started else { return }
        Task {
            guard !sendsPicture else { return }
            try? await picture.mute()
            guard !sendsPicture else { return }
            await rest(picture)
        }
    }

    /// Stops what a track records. LiveKit counts how often a camera was
    /// started, and stops it with the last.
    private func rest(_ track: Track?) async {
        _ = try? await turning?.value
        try? await track?.stop()
        guard let capturer = (track as? LocalVideoTrack)?.capturer else { return }
        while capturer.captureState == .started { _ = try? await capturer.stopCapture() }
    }

    /// By the track itself: what kind it is a server can say wrongly.
    private func publication(of track: Track?) -> LocalTrackPublication? {
        guard let track, let one = listed.last(where: { $0.track === track }) else { return nil }
        return room.localParticipant.trackPublications.values.contains { $0 === one } ? one : nil
    }

    private func isPublished(_ track: Track?) -> Bool { publication(of: track) != nil }

    /// LiveKit publishes nothing by itself any more. Should it do so after all,
    /// nobody looks after that, and beside it one of ours may not get through to
    /// the others: a new connection has only what is ours.
    private func clear() {
        let there = room.localParticipant.trackPublications.values.compactMap { $0 as? LocalTrackPublication }
        listed.removeAll { one in !there.contains { $0 === one } }
        guard there.contains(where: { one in !listed.contains { $0 === one } }) else { return }
        state("is given up: something was published by LiveKit itself")
        hears?.lost(server)
    }

    private func failed(_ what: String, _ error: Error) {
        guard !closed else { return }
        state("\(what) failed: \((error as? LiveKitError)?.type.rawValue ?? -1)")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.change.yield() }
    }

    // MARK: - The others

    /// For the log: the numbers of the keys there are under the name the server
    /// gives whoever sends this. A key under another name, or with another
    /// number than the frames have, opens nothing. And whether they count: what
    /// is opened of somebody who does not is not heard or shown.
    fileprivate func keysHeld(for publication: TrackPublication) -> String {
        let who = room.remoteParticipants.values.first { $0.trackPublications.values.contains { $0 === publication } }
        guard let identity = who?.identity?.stringValue else { return ", of nobody who is here" }
        let held = keys.map { ", keys held: \($0.numbers(of: identity))" } ?? ""
        return held + (isCounted(identity) ? "" : ", not in the call")
    }

    /// What somebody has on, by any of the names; nil while they are not here.
    func seen(_ names: [String]) -> Seen? {
        let who = room.remoteParticipants.values.first {
            let name = $0.identity?.stringValue ?? ""
            return names.contains(name) && isCounted(name)
        }
        guard let who else { return nil }
        func on(_ source: Track.Source) -> Bool {
            who.trackPublications.values.contains { $0.source == source && !$0.isMuted }
        }
        return Seen(
            microphone: on(.microphone), camera: on(.camera), share: on(.screenShareVideo), speaks: who.isSpeaking
        )
    }

    /// For the app's log: why somebody is shown without a picture, and nil where
    /// there is no reason here.
    func lacks(_ names: [String]) -> String? {
        let here = room.remoteParticipants.values.filter { names.contains($0.identity?.stringValue ?? "") }
        guard !here.isEmpty else { return "not here" }
        guard let who = here.first(where: { isCounted($0.identity?.stringValue ?? "") }) else { return "does not count" }
        let cameras = who.trackPublications.values.filter { $0.source == .camera }
        guard !cameras.isEmpty else { return "none published" }
        guard cameras.contains(where: { !$0.isMuted }) else { return "muted" }
        return cameras.contains { $0.track is RemoteVideoTrack } ? nil : "no track"
    }

    private func isCounted(_ identity: String) -> Bool { peers?.contains(identity) == true }

    /// Who the backend counts in the call: nobody else is heard or seen.
    func setPeers(_ identities: Set<String>) {
        if identities != peers { state("names that count in the call: \(identities.count)") }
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

    private func fetch(_ participant: RemoteParticipant, _ publication: TrackPublication, again: Bool = false) {
        asks.ask(ObjectIdentifier(publication), again: again) { [weak self] again in
            await self?.ask(participant, publication, again: again) ?? true
        }
    }

    /// Whether the server knows what is wanted of this picture now, or nothing is
    /// left to say of it.
    private func ask(_ participant: RemoteParticipant, _ publication: TrackPublication, again: Bool) async -> Bool {
        guard !closed, let publication = publication as? RemoteTrackPublication, publication.track is RemoteVideoTrack,
              let identity = participant.identity?.stringValue,
              participant.trackPublications.values.contains(where: { $0 === publication }),
              room.remoteParticipants.values.contains(where: { $0 === participant }) else { return true }
        let size = shown[id(identity, publication)]
        let one = ObjectIdentifier(publication)
        if wanted[one] != (size != nil) {
            wanted[one] = size != nil
            state("a picture of somebody is \(size == nil ? "not wanted" : "asked for")")
        }
        let slow = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            if !Task.isCancelled { self?.state("a word of a picture is on its way to the server for 2 s") }
        }
        defer { slow.cancel() }
        do {
            if let size { try await publication.set(preferredDimensions: size) }
            try await publication.set(enabled: size != nil)
            if again { try await publication.tellSettings() }
            untold.remove(one)
            return true
        } catch {
            guard untold.insert(one).inserted else { return false }
            state("a picture could not be \(size == nil ? "left out" : "asked for"): \((error as? LiveKitError)?.type.rawValue ?? -1)")
            return false
        }
    }

    /// What LiveKit told the server of the others' pictures while the line was
    /// away is lost, and it does not know: a line can be dead for a while before
    /// anybody notices.
    private func tellAgain() {
        lost = false
        for participant in room.remoteParticipants.values {
            for publication in participant.trackPublications.values { fetch(participant, publication, again: true) }
        }
    }

    func admitAll() { room.remoteParticipants.values.forEach(admit) }

    private func admit(_ participant: RemoteParticipant) {
        guard let identity = participant.identity?.stringValue else { return }
        for publication in participant.trackPublications.values {
            // A stream nobody encrypted is nobody's in an encrypted call.
            let counts = isCounted(identity) && (publication.encryptionType == .gcm) == (keys != nil)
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
        asks.close()
        // Silent and dark at once; the rest takes the time it takes.
        gate.close()
        change.finish()
        sending?.cancel()
        watching?.cancel()
        following?.cancel()
        let (room, voice, picture, gate) = (room!, voice, picture, gate)
        Task {
            // The next connection's voice is none of its business.
            try? await voice?.mute()
            await room.disconnect()
            VoiceGate.shared.one.leave(gate)
        }
        // Nothing says how long that takes, and the next one waits for it with its voice.
        Task {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if VoiceGate.shared.one.leave(gate) { state("does not end") }
        }
        // Also what was never published.
        Task { await rest(voice) }
        Task { await rest(picture) }
    }

    // MARK: - What LiveKit tells

    /// A media server soon gives up somebody whose own media never came up, also
    /// after it let them resume: a new connection is there sooner.
    fileprivate func torn() {
        guard !closed else { return }
        state("was torn: \(room.reconnectReason.map { "\($0)" } ?? "unknown")")
        resumes = true
        halfBack.anew()
        hears?.changed()
        guard tried, !sent, sendsVoice || sendsPicture, hears?.givesUp() == true else { return }
        state("is given up: it had sent nothing yet")
        hears?.lost(server)
    }

    fileprivate func whole() {
        guard !closed else { return }
        state("is whole again")
        resumes = false
        // One that sends does so in between what it sends.
        if publishes { lost = true } else { tellAgain() }
        change.yield()
        hears?.changed()
    }

    fileprivate func joinsAnew() {
        guard !closed else { return }
        state("joins anew")
        turn += 1
        out = []
        let before = withdrawing
        withdrawing = Task {
            await before?.value
            await withdraw()
        }
    }

    private func withdraw() async {
        for publication in room.localParticipant.trackPublications.values.compactMap({ $0 as? LocalTrackPublication }) {
            await unpublish(publication)
        }
    }

    private func unpublish(_ publication: LocalTrackPublication) async {
        let track = publication.track
        // Fails where the connection is gone already, once LiveKit has forgotten it.
        try? await room.localParticipant.unpublish(publication: publication)
        if let track { await letGo(track) }
    }

    /// Another one takes its place at once if it is still on.
    private func takeBack(_ publication: LocalTrackPublication) async {
        await unpublish(publication)
        change.yield()
    }

    /// The server takes this device to another room of its own. No call of ours
    /// asks for that: the backend connects anew.
    fileprivate func movedAway() {
        guard !closed else { return }
        state("was moved by the server")
        hears?.lost(server)
    }

    /// Another track takes its place, and one's own picture stays until that one's is there.
    private func letGo(_ track: Track) async {
        if track === voice { voice = nil }
        if track === picture { picture = nil }
        await rest(track)
    }

    fileprivate func moved(to connection: ConnectionState) {
        guard !closed else { return }
        state("is \(connection)")
        // The network is back, for the other connections too.
        if connection == .connected {
            resumes = false
            hears?.connected(server)
        } else { halfBack.anew() }
        if connection == .disconnected { return hears?.lost(server) ?? () }
        change.yield()
        hears?.changed()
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
        wanted[ObjectIdentifier(publication)] = nil
        untold.remove(ObjectIdentifier(publication))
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

    func room(_: Room, didStartReconnectWithMode mode: ReconnectMode) {
        tell { $0.torn() }
        anew(mode)
    }

    func room(_: Room, didCompleteReconnectWithMode _: ReconnectMode) { tell { $0.whole() } }

    func room(_: Room, didUpdateReconnectMode mode: ReconnectMode) { anew(mode) }

    private func anew(_ mode: ReconnectMode) {
        if mode == .full { tell { $0.joinsAnew() } }
    }

    func room(_: Room, didMoveToRoomNamed _: String) { tell { $0.movedAway() } }
    func room(_: Room, participantDidConnect _: RemoteParticipant) { tell { $0.otherwise() } }
    func room(_: Room, participantDidDisconnect _: RemoteParticipant) { tell { $0.otherwise() } }
    func room(_: Room, didUpdateSpeakingParticipants _: [Participant]) { tell { $0.otherwise() } }
    func room(_: Room, participant _: RemoteParticipant, didPublishTrack _: RemoteTrackPublication) { tell { $0.otherwise() } }
    func room(_: Room, participant _: LocalParticipant, didPublishTrack _: LocalTrackPublication) { tell { $0.otherwise() } }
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
        let what = trackPublication.kind == .audio ? "sound" : "picture"
        tell { $0.state("\(what) of somebody: \(state.toString())\($0.keysHeld(for: trackPublication))") }
    }
}
