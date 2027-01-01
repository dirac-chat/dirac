import AVFoundation
import LiveKit
import UIKit

/// What the backend tells a call (`Told` in `own_call_ios.rs`), by its event.
private struct Connect: Decodable {
    let server: UInt32
    let url: String
    let token: String
    let publish, encrypted, elsewhere: Bool
}

private struct Server: Decodable { let server: UInt32 }
private struct Index: Decodable { let index: Int32 }
private struct PeerKey: Decodable { let identities: [String]; let index: Int32 }
private struct Peers: Decodable { let server: UInt32; let identities: [String] }
private struct Ringing: Decodable { let on: Bool }
private struct Reaction: Decodable { let person, emoji: String }
private struct Step: Decodable { let what: String }
private struct Ended: Decodable { let why, code: String }

/// Somebody in the call as the backend tells it: `id` is their user and device.
struct Person: Decodable {
    let userId, deviceId: String
    let own: Bool
    let hand: Int64?
    /// By every name a media server may give them.
    let names: [String]
    var id: String { "\(userId)|\(deviceId)" }
}

/// How the page starts a call (`EngineStart` in `engine.ts`).
struct Start: Decodable {
    let call, account, roomId, begin: String
    let microphone, camera, sound, held, blur: Bool
}

/// What the page asks of it (`Asked` in `engine.ts`).
struct Asked: Decodable {
    let call, what: String
    let on: Bool?
    let person: String?
    let volume: Double?
    let emoji, name: String?
    /// With the microphone: how many mutes outside the page it knew of.
    let mutes: Int?
}

/// A call, from its start to its end: the backend's side and the media side,
/// tied together. The same as Android's `OwnCall.kt`.
@MainActor
final class OwnCall {
    static let own = "me"

    /// The page's name for it.
    let name: String
    private(set) var number: Int64 = 0
    var pictures: CallPictures?

    private let account, room, begin: String
    private(set) var devices: CallDevices
    private let keys = CallKeys()
    private var media: [UInt32: CallMedia] = [:]
    private var publisher: CallMedia?
    private var torn = Torn()
    private var quarrel = Torn()
    private var another = Another()
    private var keptBack = KeptBack()
    private var arrival = Arrival()
    private var tracks = Given<Track>()
    private var peers: [UInt32: Set<String>] = [:]
    private var people: [Person] = []
    private var rings = false
    /// By the person: what was last seen of them, also while their connection
    /// is away.
    private var last: [String: CallMedia.Seen] = [:]
    /// What the user set for somebody, for this call.
    private var heard: [String: (muted: Bool, volume: Double)] = [:]
    /// By the names at the media servers. No picture is fetched before the
    /// page has said where it goes.
    private var shown: [String: Dimensions] = [:]
    private var front = true
    private var joined = false
    private var due = false
    private var ending = false
    /// How often the microphone went on.
    private var opened: [CallDevices.Device: Int] = [:]
    private var over = false
    private var awake = UIBackgroundTaskIdentifier.invalid
    var isOver: Bool { over }
    private var told = ""
    /// What the page was last told of the others' cameras, for the app's log.
    private var cameras: [String: String] = [:]
    /// What the system asks the user for right now.
    private var asking: Set<CallDevices.Device> = []
    private var interruptions: NSObjectProtocol?

    init(_ start: Start) {
        name = start.call
        account = start.account
        room = start.roomId
        begin = start.begin
        // Answered on the lock screen, a call begins there.
        let away = UIApplication.shared.applicationState == .background
        devices = CallDevices(sound: start.sound, held: start.held, away: away)
        if start.microphone { choose(.microphone, true) }
        if start.camera { choose(.camera, true) }
    }

    func start() {
        // Another app beside this one took the camera, or the device is too hot for it.
        interruptions = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.wasInterruptedNotification, object: nil, queue: .main
        ) { [weak self] news in
            let why = (news.userInfo?[AVCaptureSessionInterruptionReasonKey] as? Int)
                .flatMap { AVCaptureSession.InterruptionReason(rawValue: $0) }
            guard why == .videoDeviceInUseByAnotherClient || why == .videoDeviceNotAvailableWithMultipleForegroundApps
                || why == .videoDeviceNotAvailableDueToSystemPressure
            else { return }
            MainActor.assumeIsolated { self?.refused(.camera, .unavailable) }
        }
        tellMuted()
        number = dirac_own_call_start(account, room, begin)
        pictures?.source = self
        // A server may ask for the first pictures before the page has.
        pictures?.follow()
        changed()
    }

    // MARK: - From the backend

    func hear(_ event: String, _ data: Data, _ key: Data?) {
        guard !over else { return }
        do { try heard(event, data, key) } catch { log("what the backend tells of \(event) is not understood") }
    }

    private func heard(_ event: String, _ data: Data, _ key: Data?) throws {
        func read<T: Decodable>(_: T.Type) throws -> T { try JSONDecoder().decode(T.self, from: data) }
        switch event {
        case "connect": connect(try read(Connect.self))
        case "close": drop(try read(Server.self).server)
        case "ownKey": if let key { keys.setOwn(try read(Index.self).index, key) }
        case "useOwnKey":
            keys.useOwn(try read(Index.self).index)
            log("another own key, number \(try read(Index.self).index)")
        case "peerKey":
            guard let key else { return }
            let of = try read(PeerKey.self)
            for identity in of.identities { keys.setPeer(identity, of.index, key) }
            let here = media.values.contains { $0.seen(of.identities) != nil }
            log("a key of somebody\(here ? "" : " who is not here yet"), number \(of.index)")
        case "peers":
            let of = try read(Peers.self)
            peers[of.server] = Set(of.identities)
            media[of.server]?.setPeers(Set(of.identities))
        case "people":
            people = try read([Person].self)
            log("people in the call: \(people.count)")
            let there = Set(people.map(\.id))
            last = last.filter { there.contains($0.key) }
            pictures?.follow()
            changed()
        case "ringing":
            rings = try read(Ringing.self).on
            changed()
        case "reaction":
            let one = try read(Reaction.self)
            tell("reaction", ["person": one.person, "emoji": one.emoji])
        case "step":
            let what = try read(Step.self).what
            if what == "joined", !joined {
                joined = true
                changed()
            }
            // Which key, and to how many. Not all steps: some name a server.
            if what.range(of: "^key [0-9]{1,3} (sent to [0-9]{1,4}|not known to be sent)$", options: .regularExpression) != nil { log(what) }
        case "ended":
            let end = try read(Ended.self)
            log("ended \(end.code.isEmpty ? "hung up" : end.code)")
            self.end(end.why, end.code)
        default: break
        }
    }

    private func connect(_ to: Connect) {
        guard !ending else { return }
        // Somebody else's media server: LiveKit connects by itself, to
        // whatever address the name has by then, and iOS offers no way to
        // check that one. Not used until there is one.
        guard !to.elsewhere else { return log("media \(to.server) is another homeserver's: left out") }
        let one = CallMedia(
            server: to.server, keys: to.encrypted ? keys : nil, publishes: to.publish, front: front, hears: self
        )
        media.updateValue(one, forKey: to.server)?.close()
        if to.publish { publisher = one }
        one.setPeers(peers[to.server] ?? [])
        one.setShown(shown)
        apply(to: one)
        one.connect(to.url, to.token)
    }

    /// Does what was asked for at `press`. Where that turns the microphone or the
    /// camera off, the app's log says a second later when the last of it went on, and
    /// when its gate closed where that was not at once.
    func silences(since press: TimeInterval, closed: TimeInterval? = nil, _ act: () -> Void) {
        let was = devices
        act()
        let took = Int(((closed ?? press) - press) * 1000)
        if took > 20 { log("the gate closed \(took) ms after the word") }
        for device in [CallDevices.Device.microphone, .camera] where was.on(device) && !devices.on(device) {
            let before = opened[device]
            let what = device == .microphone ? "sound" : "picture"
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                // On again meanwhile, it lets some through.
                guard let self, before == opened[device] else { return }
                // After somebody spoke this is an alarm: then nothing guards the microphone.
                guard let last = device == .microphone ? VoiceGate.shared.lastSound : PictureGate.lastPicture else {
                    return log("\(device) off: no \(what) went through the gate")
                }
                let at = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime + last
                log("\(device) off: the last \(what) went on \(Int((last - press) * 1000)) ms after the word, at \(Int(at * 1000))")
            }
        }
    }

    // MARK: - From the page

    func ask(_ asked: Asked) {
        let on = asked.on ?? false
        switch asked.what {
        case "microphone":
            guard !on || devices.counts(knowing: asked.mutes) else { return log("an unmute from before a mute") }
            choose(.microphone, on)
        case "camera": choose(.camera, on)
        case "sound":
            // Also while iOS still asks the user.
            if !on { asking.remove(.microphone) }
            change { $0.chooseSound(on) }
        case "hold": change { $0.hold(on, bySystem: false) }
        case "flip":
            front.toggle()
            publisher?.setFront(front)
            pictures?.follow()
            changed()
        case "hear":
            guard let person = asked.person else { return }
            heard[person] = (!on, min(max(asked.volume ?? 1, 0), 1))
            media.values.forEach { $0.admitAll() }
            changed()
        case "hand": dirac_own_call_hand(number, on)
        case "react": dirac_own_call_react(number, asked.emoji ?? "", asked.name ?? "")
        case "hangUp": hangUp()
        case "close":
            // The page gave this try up: a mute it was not told of yet counts for the next one.
            tellState()
            close()
        default: break // `blur` is not there yet.
        }
    }

    /// What is asked of it outside the app (`OwnCalls.system`).
    func system(_ what: String) {
        switch what {
        case "mute":
            asking.remove(.microphone)
            change { $0.muteOutside() }
        case "unmute": choose(.microphone, true)
        case "hold": change { $0.hold(true, bySystem: true) }
        case "resume": change { $0.hold(false, bySystem: true) }
        case "end": return hangUp()
        default: break
        }
        // Also where it did not come to that, as without leave to record.
        tellMuted()
    }

    /// The user's own word. iOS asks them the first time, and the device is off
    /// until they have answered.
    private func choose(_ device: CallDevices.Device, _ on: Bool) {
        asking.remove(device)
        guard on, !CallMedia.pretends else { return change { $0.choose(device, on) } }
        let kind: AVMediaType = device == .camera ? .video : .audio
        switch AVCaptureDevice.authorizationStatus(for: kind) {
        case .authorized: change { $0.choose(device, true) }
        case .notDetermined:
            asking.insert(device)
            AVCaptureDevice.requestAccess(for: kind) { _ in
                Task { @MainActor in
                    // Before anything is recorded for it.
                    CallSound.again()
                    // Turned off meanwhile, or another call by now.
                    if self.asking.contains(device), !self.over { self.choose(device, true) }
                }
            }
        default:
            change { $0.choose(device, true) }
            refused(device, .blocked)
        }
    }

    private func change(_ act: (inout CallDevices) -> Void) {
        let before = devices
        act(&devices)
        guard devices != before else { return }
        for one in [CallDevices.Device.microphone, .camera] where devices.on(one) && !before.on(one) { opened[one, default: 0] += 1 }
        applyAll()
        tellMuted()
    }

    /// What is sent is what the system shows, and not what the page says.
    private func tellMuted() { dirac_own_call_muted(devices.chosen(.microphone) ? 0 : 1) }

    /// The app left the screen, or is back.
    func setAway(_ away: Bool) { change { $0.away = away } }

    private func applyAll() {
        quarrel.anew()
        another.anew()
        media.values.forEach(apply)
        changed()
    }

    private func apply(to one: CallMedia) {
        one.setDevices(microphone: devices.on(.microphone), camera: devices.on(.camera), plays: devices.hears)
    }

    // MARK: - To the page

    private func tell(_ event: String, _ news: [String: Any]) {
        var news = news
        news["call"] = name
        guard let data = try? JSONSerialization.data(withJSONObject: news, options: .sortedKeys) else { return }
        dirac_own_call_tell_page(event, String(decoding: data, as: UTF8.self))
    }

    /// Many things change at once: they are told once.
    func changed() {
        guard !due, !over else { return }
        due = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            guard let self else { return }
            due = false
            guard !over else { return }
            let nothingOn = !devices.on(.microphone) && !devices.on(.camera)
            let stubborn = publisher?.stubborn == true
            keptBack.look(
                whole: publisher?.ready == true && !stubborn,
                out: (nothingOn || publisher?.getsOut == true) && !stubborn
            )
            let before = arrival.yes
            arrival.look(connected: publisher?.connected == true, on: !nothingOn, out: publisher?.getsSomethingOut == true)
            if arrival.yes != before { log("there is a way for sound and pictures") }
            tellState()
        }
    }

    private func tellState() {
        guard !over else { return }
        let state = state()
        noteCameras()
        let text = String(describing: (try? JSONSerialization.data(withJSONObject: state, options: .sortedKeys)).map { String(decoding: $0, as: UTF8.self) })
        guard text != told else { return }
        told = text
        tell("state", state)
    }

    /// Logs what the page is told of each of the others' cameras as it changes, and
    /// why one counts as off. Names nobody.
    private func noteCameras() {
        var now: [String: String] = [:]
        for person in people where !person.own {
            let all = media.values.map { $0.lacks(person.names) }
            let why = all.contains(nil) ? "a picture is there" : all.first { $0 != "not here" } ?? "not here"
            now[person.id] = "\(last[person.id]?.camera == true ? "on" : "off"), \(why ?? "")"
        }
        for (id, what) in now where cameras[id] != what { log("the page is told of a camera: \(what)") }
        cameras = now
    }

    /// All of the call as it is now (`EngineState` in `engine.ts`).
    private func state() -> [String: Any] {
        [
            "joined": joined,
            "ringing": rings,
            "reconnecting": joined && publisher?.connected != true,
            "keptBack": keptBack.on || publisher?.isStuck == true,
            "arrived": arrival.yes,
            "microphone": devices.on(.microphone),
            "camera": devices.on(.camera),
            "sound": devices.hears,
            "held": devices.held,
            "mutes": devices.mutes,
            "front": front,
            "chosen": [
                "microphone": devices.chosen(.microphone),
                "camera": devices.chosen(.camera),
                "sound": devices.soundChosen,
            ],
            "refused": Dictionary(uniqueKeysWithValues: devices.refused.map { ($0.key.rawValue, $0.value.rawValue) }),
            "people": people.map(state(of:)),
        ]
    }

    private func state(of person: Person) -> [String: Any] {
        var told: [String: Any] = [
            "id": person.id, "userId": person.userId, "deviceId": person.deviceId, "own": person.own,
        ]
        if let hand = person.hand { told["hand"] = hand }
        if person.own {
            told["microphone"] = devices.on(.microphone)
            told["camera"] = devices.on(.camera)
            told["share"] = false
            told["speaks"] = devices.on(.microphone) && publisher?.speaks == true
        } else {
            let now = media.values.lazy.compactMap { $0.seen(person.names) }.first
            if let now { last[person.id] = now }
            // Before they are at a media server nobody knows what they have on.
            let seen = last[person.id]
            if let seen { told["microphone"] = seen.microphone }
            told["camera"] = seen?.camera ?? false
            told["share"] = seen?.share ?? false
            told["speaks"] = now?.speaks ?? false
        }
        if let set = heard[person.id] {
            told["muted"] = set.muted
            told["volume"] = set.volume
        }
        return told
    }

    // MARK: - The end

    private func drop(_ server: UInt32) {
        guard let one = media.removeValue(forKey: server) else { return }
        if publisher === one { publisher = nil }
        peers[server] = nil
        one.close()
        if tracks.drop(server) { pictures?.follow() }
        changed()
    }

    /// Leaves. The media stops at once, whatever becomes of the leave.
    private func hangUp() {
        guard !ending else { return }
        ending = true
        stayAwake()
        Array(media.keys).forEach(drop)
        dirac_own_call_hang_up(number)
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.end("hung up", "") }
    }

    /// Without its sound iOS may stop the app off the screen, and the others
    /// would see the user until the homeserver misses them.
    private func stayAwake() {
        awake = UIApplication.shared.beginBackgroundTask(withName: "leave the call") { self.rest() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { self.rest() }
    }

    private func rest() {
        guard awake != .invalid else { return }
        UIApplication.shared.endBackgroundTask(awake)
        awake = .invalid
    }

    private func end(_ why: String, _ code: String) {
        guard !over else { return }
        // Who hung up is out of the call, whatever went wrong meanwhile: the page
        // would try again. Where nobody does, the system's screen has to go too,
        // also while the page stands still.
        let code = ending ? "" : code
        // For its next try the page has to know of a mute that is not told yet.
        if code.isEmpty { dirac_own_call_over(ending) } else { tellState() }
        close()
        tell("ended", ["message": why, "code": code])
    }

    /// Lets go of all at once.
    func close() {
        guard !over else { return }
        ending = true
        Array(media.keys).forEach(drop)
        over = true
        if let interruptions { NotificationCenter.default.removeObserver(interruptions) }
        dirac_own_call_muted(-1)
        dirac_own_call_close(number)
        if pictures?.source === self { pictures?.source = nil }
    }
}

extension OwnCall: CallMedia.Hears {
    func connected(_ server: UInt32) { dirac_own_call_connected(number, server) }

    func lost(_ server: UInt32) {
        guard !ending else { return }
        drop(server)
        dirac_own_call_lost(number, server)
    }

    func gotOut() { torn.anew() }
    func givesUp() -> Bool { torn.givesUp() }
    func quarrels() -> Bool { quarrel.givesUp() }
    func allGotOut() { another.anew() }
    func leavesStuck() -> Bool { another.isDue(ProcessInfo.processInfo.systemUptime) }

    func video(_ server: UInt32, _ id: String, _ track: Track?) {
        if tracks.give(id, by: server, track) { pictures?.follow() }
    }

    func refused(_ device: CallDevices.Device, _ why: CallDevices.Refusal) {
        log("\(device) refused: \(why)")
        change { $0.refuse(device, why) }
    }

    func volume(of identity: String) -> Double {
        guard let person = people.first(where: { $0.names.contains(identity) }), let set = heard[person.id] else {
            return 1
        }
        return set.muted ? 0 : set.volume
    }
}

extension OwnCall: CallPictures.Source {
    /// The page knows people and not their names at a media server.
    private func ids(_ id: String) -> [String] {
        guard id != Self.own, let cut = id.firstIndex(of: ":") else { return [id] }
        let person = id[id.index(after: cut)...]
        return (people.first { $0.id == person }?.names ?? []).map { "\(id[...cut])\($0)" }
    }

    func track(_ id: String) -> VideoTrack? { ids(id).lazy.compactMap { self.tracks[$0] as? VideoTrack }.first }

    /// As in a mirror, like everywhere else; the back camera is not.
    func mirrored(_ id: String) -> Bool { id == Self.own && front }

    func seen(_ sizes: [String: Dimensions]) {
        var all: [String: Dimensions] = [:]
        for (id, size) in sizes { for one in ids(id) { all[one] = size } }
        shown = all
        media.values.forEach { $0.setShown(all) }
    }
}
