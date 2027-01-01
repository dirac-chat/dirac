import AVFoundation
import LiveKit
import WebKit

/// What a test in the simulator, which has no camera, sends in place of the
/// microphone and the camera, and what it recognizes of the others after
/// decoding: a tone of each sender's own that beats five times a second, and a
/// bright bar that wanders over a picture of one color. The same signals as
/// Android's `TestSignals.kt`, which the browsers of
/// `web/tests/own-call/signals.mjs` know. Never there on a device.
@MainActor
final class TestSignals {
    #if targetEnvironment(simulator)
    static let shared: TestSignals? = ProcessInfo.processInfo.environment["DIRAC_CALL_SIGNALS"] == nil ? nil : TestSignals()
    /// Leaves out the encryption, so that a test can show that it would notice.
    static let plain = ProcessInfo.processInfo.environment["DIRAC_CALL_SIGNALS"] == "plain"
    /// Has it known only late who counts in the call: "late", or "untold", where the page is not told of it.
    static let peers = ProcessInfo.processInfo.environment["DIRAC_TEST_PEERS"]
    #else
    static let shared: TestSignals? = nil
    static let plain = false
    static let peers: String? = nil
    #endif

    nonisolated static let ownTone = 700.0
    nonisolated static let tones = [700, 1100, 1700]
    nonisolated static let size = (width: 640, height: 360)

    private let voice = Tone()
    private var painter: Painter?
    private var silence: AVAudioPlayer?
    private let notes = Notes()
    /// LiveKit holds them weakly.
    private var kept: [AnyObject] = []

    private init() {
        Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
            MainActor.assumeIsolated { TestSignals.shared?.report() }
        }
        #if targetEnvironment(simulator)
        // The simulator has no call screen: a test says what the user does there, as
        // `simctl spawn <device> notifyutil -p chat.dirac.test.mute`.
        for what in ["mute", "unmute", "hold", "resume", "end"] {
            CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, name, _, _ in
                guard let what = (name?.rawValue as String?)?.split(separator: ".").last else { return }
                let does = MainActor.assumeIsolated { OwnCalls.system(String(what)) }
                log("the test asks from outside: \(what), \(does)")
            }, "chat.dirac.test.\(what)" as CFString, nil, .deliverImmediately)
        }
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            MainActor.assumeIsolated { TestSignals.shared?.busy = true }
        }, "chat.dirac.test.busy" as CFString, nil, .deliverImmediately)
        // As a phone call does: the system takes the app's sound, and with it what keeps it running.
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            MainActor.assumeIsolated {
                CallSound.active(false)
                do {
                    try AVAudioSession.sharedInstance().setActive(false)
                    log("the test took the call's sound")
                } catch {
                    log("the test could not take the call's sound")
                }
            }
        }, "chat.dirac.test.quiet" as CFString, nil, .deliverImmediately)
        pulse.begin()
        #endif
    }

    /// The next word of the page then finds the main thread busy for two seconds,
    /// between the word and what the call does: `notifyutil -p chat.dirac.test.busy`.
    private var busy = false

    private let pulse = Pulse()

    /// Of a word that turns something off, in the app's log: whether the main thread
    /// was held up in the second before, and by whose doing.
    nonisolated static func came(_ word: TimeInterval) {
        #if targetEnvironment(simulator)
        guard Thread.isMainThread else { return }
        MainActor.assumeIsolated { shared?.pulse.tell(word) }
        #endif
    }

    /// How the main thread fares beside another one. Both turn every twentieth of a
    /// second where nothing holds them: the main one late and at work, the app held
    /// it; late and not at work while the other was on time, it waited for something;
    /// both late, the machine let neither run.
    private final class Pulse: @unchecked Sendable {
        private static let step = 0.05
        private let lock = NSLock()
        private var main = Turns()
        private var other = Turns()
        private var beside: DispatchSourceTimer?

        /// On the main thread.
        func begin() {
            let timer = Timer(timeInterval: Self.step, repeats: true) { [weak self] _ in self?.turn() }
            RunLoop.main.add(timer, forMode: .common)
            let queue = DispatchQueue(label: "chat.dirac.test.pulse", qos: .userInteractive)
            let beside = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
            beside.schedule(deadline: .now(), repeating: Self.step, leeway: .milliseconds(1))
            beside.setEventHandler { [weak self] in self?.turnBeside() }
            beside.resume()
            self.beside = beside
        }

        /// How long this thread has worked, in seconds.
        private static var worked: TimeInterval { Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) / 1e9 }

        private func turn() {
            let worked = Self.worked
            lock.withLock { main.turn(at: ProcessInfo.processInfo.systemUptime, worked: worked) }
        }

        private func turnBeside() { lock.withLock { other.turn(at: ProcessInfo.processInfo.systemUptime) } }

        func tell(_ word: TimeInterval) {
            let worked = Self.worked
            let (own, others) = lock.withLock {
                (main.longest(until: word, worked: worked), other.longest(until: word))
            }
            let at = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime + word
            log("the word of \(Int(at * 1000)): in the second before it the main thread took \(Int(own.took * 1000)) ms "
                + "to a turn, over \(Int(own.ended * 1000)) ms before, \(Int(own.worked * 1000)) of them at work, and another one \(Int(others.took * 1000)) ms")
        }
    }

    /// To read that word takes a second then as well.
    nonisolated static func readSlowly() {
        #if targetEnvironment(simulator)
        guard Thread.isMainThread, MainActor.assumeIsolated({ shared?.busy == true }) else { return }
        log("the test reads the page's word slowly")
        Thread.sleep(forTimeInterval: 1)
        #endif
    }

    nonisolated static func keepBusy() {
        #if targetEnvironment(simulator)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard shared?.busy == true else { return }
                shared?.busy = false
                log("the test keeps the main thread busy")
                Thread.sleep(forTimeInterval: 2)
            }
        }
        #endif
    }

    /// Before any sound: LiveKit then uses no device at all, neither the Mac's
    /// microphone nor its speakers. What comes in is decoded all the same.
    func takeSound() {
        VoiceGate.shared.set(voice: voice)
        try? AudioManager.shared.setManualRenderingMode(true)
        log("the test's sound uses \(makesNoSound ? "no" : "a") device")
    }

    /// A call that uses no device plays nothing, and iOS would stop the app off
    /// the screen, as it does to no real call. So silence runs meanwhile: zeros.
    func keepAwake(_ on: Bool) {
        guard on else { return silence = nil }
        guard silence == nil else { return }
        let rate: UInt32 = 8_000
        var wav = Data()
        func add<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        wav.append(contentsOf: "RIFF".utf8); add(36 + rate * 2)
        wav.append(contentsOf: "WAVEfmt ".utf8); add(UInt32(16)); add(UInt16(1)); add(UInt16(1))
        add(rate); add(rate * 2); add(UInt16(2)); add(UInt16(16))
        wav.append(contentsOf: "data".utf8); add(rate * 2)
        wav.append(Data(count: Int(rate) * 2))
        silence = try? AVAudioPlayer(data: wav)
        silence?.numberOfLoops = -1
        if silence?.play() != true { log("the test's silence does not run") }
    }

    /// Without this no sound runs in a test: somebody may sit beside the Mac.
    var makesNoSound: Bool { AudioManager.shared.isManualRenderingMode }

    /// The page makes no sound of its own either, from its first line on.
    static func hush(_ web: WKWebView) {
        guard shared != nil else { return }
        let silence = "window.AudioContext = window.webkitAudioContext = undefined;"
            + "HTMLMediaElement.prototype.play = function () { this.muted = true; return Promise.resolve(); };"
        web.configuration.userContentController.addUserScript(
            WKUserScript(source: silence, injectionTime: .atDocumentStart, forMainFrameOnly: false)
        )
        web.evaluateJavaScript(silence)
    }

    func picture() async -> LocalVideoTrack {
        let track = await LocalVideoTrack.createBufferTrack(name: "pattern", source: .camera)
        painter = Painter(track)
        return track
    }

    /// Its pictures come on a thread of their own, as a camera's do: they go on
    /// while the app's main one is busy.
    private final class Painter: @unchecked Sendable {
        private let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "chat.dirac.test.camera"))
        private let track: LocalVideoTrack
        private var at = 0

        init(_ track: LocalVideoTrack) {
            self.track = track
            timer.schedule(deadline: .now() + 1.0 / 15, repeating: 1.0 / 15)
            timer.setEventHandler { [weak self] in self?.paint() }
            timer.resume()
        }

        deinit { timer.cancel() }

        private func paint() {
            guard let capturer = track.capturer as? BufferCapturer, let frame = TestSignals.frame(at) else { return }
            at += 1
            capturer.capture(frame)
        }
    }

    /// A white bar over blue.
    private nonisolated static func frame(_ at: Int) -> CVPixelBuffer? {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(
            nil, size.width, size.height, kCVPixelFormatType_32BGRA,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &made
        )
        guard let made else { return nil }
        CVPixelBufferLockBaseAddress(made, [])
        defer { CVPixelBufferUnlockBaseAddress(made, []) }
        guard let base = CVPixelBufferGetBaseAddress(made) else { return nil }
        let row = CVPixelBufferGetBytesPerRow(made)
        let bar = at * 21 % size.width
        for y in 0 ..< size.height {
            let line = base.advanced(by: y * row).assumingMemoryBound(to: UInt32.self)
            for x in 0 ..< size.width {
                line[x] = (bar ..< bar + 64).contains(x) ? 0xFFFF_FFFF : 0xFF1E_3CC8
            }
        }
        return made
    }

    func listen(_ from: String, _ track: RemoteAudioTrack) {
        let ear = Ear(notes, track)
        kept.append(ear)
        track.add(audioRenderer: ear)
    }

    func watch(_ from: String, _ track: RemoteVideoTrack) {
        let eye = Eye(notes)
        kept.append(eye)
        track.add(videoRenderer: eye)
    }

    /// Twice a second to the page, for the test that listens there: when what
    /// was decoded, by the wall clock, as `window.__decoded` of the browsers.
    private func report() {
        let new = notes.take()
        guard !new.isEmpty, let data = try? JSONSerialization.data(withJSONObject: new) else { return }
        dirac_own_call_tell_page("signals", String(decoding: data, as: UTF8.self))
    }

    private final class Notes: @unchecked Sendable {
        private let lock = NSLock()
        private var all: [String: [Int]] = [:]

        func note(_ what: String) {
            let now = Int(Date().timeIntervalSince1970 * 1000)
            lock.withLock { all[what, default: []].append(now) }
        }

        func take() -> [String: [Int]] {
            lock.withLock {
                defer { all = [:] }
                return all
            }
        }
    }

    private final class Tone: NSObject, AudioCustomProcessingDelegate, @unchecked Sendable {
        private var rate = 48000
        private var at = 0

        func audioProcessingInitialize(sampleRate: Int, channels _: Int) { rate = sampleRate }
        func audioProcessingRelease() {}

        func audioProcessingProcess(audioBuffer: LKAudioBuffer) {
            for channel in 0 ..< audioBuffer.channels {
                let samples = audioBuffer.rawBuffer(forChannel: channel)
                for i in 0 ..< audioBuffer.frames {
                    let t = at + i
                    let angle = 2 * Double.pi * TestSignals.ownTone * Double(t) / Double(rate)
                    samples[i] = t * 10 / rate % 2 == 0 ? Float(8000 * sin(angle)) : 0
                }
            }
            at += audioBuffer.frames
        }
    }

    /// The one of the tones that makes up most of the sound, if one does; a
    /// twentieth of a second at a time.
    private final class Ear: NSObject, AudioRenderer, @unchecked Sendable {
        private let notes: Notes
        private weak var track: RemoteAudioTrack?
        private var block: [Double] = []

        init(_ notes: Notes, _ track: RemoteAudioTrack) {
            self.notes = notes
            self.track = track
        }

        func render(pcmBuffer: AVAudioPCMBuffer) {
            // It comes here before its volume counts: what is turned down is not heard.
            guard track?.volume ?? 0 > 0 else { return }
            let rate = pcmBuffer.format.sampleRate
            let step = pcmBuffer.stride
            for i in 0 ..< Int(pcmBuffer.frameLength) {
                if let whole = pcmBuffer.int16ChannelData {
                    block.append(Double(whole[0][i * step]))
                } else if let parts = pcmBuffer.floatChannelData {
                    block.append(Double(parts[0][i * step]) * 32768)
                }
                if block.count >= Int(rate / 20) {
                    hear(rate)
                    block.removeAll(keepingCapacity: true)
                }
            }
        }

        private func hear(_ rate: Double) {
            let all = block.reduce(0) { $0 + $1 * $1 }
            guard all / Double(block.count) >= 12 * 12 else { return }
            let tone = TestSignals.tones.first { tone in
                var (re, im) = (0.0, 0.0)
                for (i, sample) in block.enumerated() {
                    let angle = 2 * Double.pi * Double(tone) * Double(i) / rate
                    re += sample * cos(angle)
                    im += sample * sin(angle)
                }
                return 2 * (re * re + im * im) / Double(block.count) > 0.5 * all
            }
            if let tone { notes.note("tone:\(tone)") }
        }
    }

    /// Notes the picture's color each time the bar has moved.
    private final class Eye: NSObject, VideoRenderer, @unchecked Sendable {
        private static let columns = 16
        private let notes: Notes
        private var place = -1

        init(_ notes: Notes) { self.notes = notes }

        @MainActor var isAdaptiveStreamEnabled: Bool { false }
        @MainActor var adaptiveStreamSize: CGSize { .zero }

        func render(frame: VideoFrame) {
            guard let whole = frame.buffer.toI420() else { return }
            whole.withUnsafePlanes { planes in
                let (width, y) = (Int(planes.width), Int(planes.height) / 2)
                func at(_ column: Int) -> Int { (2 * column + 1) * width / (2 * Self.columns) }
                let light = (0 ..< Self.columns).map { planes.dataY[y * Int(planes.strideY) + at($0)] }
                guard let best = light.indices.max(by: { light[$0] < light[$1] }), light[best] > 150, best != place else { return }
                defer { place = best }
                guard place >= 0 else { return }
                // The color away from the bar.
                let x = at((best + Self.columns / 2) % Self.columns)
                let u = Int(planes.dataU[y / 2 * Int(planes.strideU) + x / 2]) - 128
                let v = Int(planes.dataV[y / 2 * Int(planes.strideV) + x / 2]) - 128
                let color = u > 20 && u > v ? "blue" : v > 20 ? "red" : "green"
                notes.note("picture:\(color)")
            }
        }
    }
}
