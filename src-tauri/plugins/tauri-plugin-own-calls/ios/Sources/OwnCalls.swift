import AVFoundation
import LiveKit
import UIKit
import WebKit

/// A line for the app's own log. It names no server, room or person.
func log(_ line: String) { dirac_own_call_log(line) }

/// The way in from Rust, which finds this class by its name
/// (`backend/host-tauri/src/own_call_ios.rs`, `../../src/ios.rs`): nothing in
/// Rust is linked against Swift. One call at a time; each has a name, and
/// nothing of one that is over reaches the next.
@objc(DiracOwnCalls)
final class OwnCalls: NSObject {
    @MainActor private static var call: OwnCall?
    @MainActor private static var pictures: CallPictures?

    /// The app's web view is there.
    @objc static func webView(_ web: WKWebView) {
        onMain {
            pictures = CallPictures(under: web)
            TestSignals.hush(web)
            for (name, away) in [
                (UIApplication.didEnterBackgroundNotification, true), (UIApplication.willEnterForegroundNotification, false),
            ] {
                NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
                    MainActor.assumeIsolated {
                        pictures?.away = away
                        call?.setAway(away)
                    }
                }
            }
        }
    }

    @objc static func start(_ json: String) {
        onMain {
            guard let start = try? JSONDecoder().decode(Start.self, from: Data(json.utf8)) else { return }
            call?.close()
            CallSound.setUp()
            tryWord()
            let one = OwnCall(start)
            one.pictures = pictures
            call = one
            one.start()
        }
    }

    /// The way of a word that turns something off, gone once before there is a
    /// microphone: what is used for the first time is slow.
    private static func tryWord() {
        _ = try? JSONDecoder().decode(Asked.self, from: Data(#"{"call":"","what":"hold","on":true}"#.utf8))
        let taken = Hush.taken(by: "hold", on: true)
        Hush.shared.begin(taken)
        Hush.shared.end(taken)
    }

    /// `what` and `on` are in `json` too. They come beside it, as to read it can take
    /// long the first time and on a busy device: what they turn off is off before.
    @objc static func ask(_ json: String, what: String, on: Bool) {
        let press = ProcessInfo.processInfo.systemUptime
        let taken = Hush.taken(by: what, on: on)
        Hush.shared.begin(taken)
        let closed = ProcessInfo.processInfo.systemUptime
        if !taken.isEmpty { TestSignals.came(press) }
        TestSignals.readSlowly()
        guard let asked = try? JSONDecoder().decode(Asked.self, from: Data(json.utf8)) else {
            return Hush.shared.end(taken)
        }
        TestSignals.keepBusy()
        onMain {
            defer { Hush.shared.end(taken) }
            guard let call, call.name == asked.call else { return }
            call.silences(since: press, closed: taken.isEmpty ? press : closed) { call.ask(asked) }
        }
    }

    /// The user, or a phone call, asked for `what` outside the app: on the
    /// system's call screen, a headset or the lock screen. Whether there is a
    /// call of these to do it, on the main thread. The page is not asked: iOS
    /// stops it off the screen. It hears of the change as of any other.
    @objc static func system(_ what: String) -> Bool {
        guard Thread.isMainThread else { return false }
        return MainActor.assumeIsolated {
            guard let call, !call.isOver else { return false }
            // As the system said it, which can be long before this.
            let word = Hush.shared.since(Hush.taken(outside: what)) ?? ProcessInfo.processInfo.systemUptime
            call.silences(since: word) { call.system(what) }
            return true
        }
    }

    /// The same words, as the system says them and before the main thread has them:
    /// what `what` turns off is so from here until that has done it.
    @objc static func hush(_ what: String, begins: Bool) {
        let taken = Hush.taken(outside: what)
        if begins { Hush.shared.begin(taken) } else { Hush.shared.end(taken) }
    }

    /// What the backend tells the call `number`, in order, on any thread.
    @objc static func tell(_ number: Int64, event: String, data: Data, key: Data?) {
        onMain {
            guard let call, call.number == number else { return }
            call.hear(event, data, key)
        }
    }

    /// A page starts to load: the call of the one before is over.
    @objc static func pageStarted() {
        let taken = Hush.taken(by: "close", on: false)
        Hush.shared.begin(taken)
        onMain {
            defer { Hush.shared.end(taken) }
            call?.close()
            call = nil
            pictures?.clear()
        }
    }

    /// The system activated the app's audio session, or took it.
    @objc static func sound(_ active: Bool) { onMain { CallSound.active(active) } }

    private static func onMain(_ act: @escaping @MainActor () -> Void) {
        DispatchQueue.main.async { MainActor.assumeIsolated(act) }
    }
}

/// The app's audio session has one owner, CallKit's side in Rust
/// (`ios_callkit.rs`, `ios_call_sound.rs`): it is configured before a call and
/// activated by the system. LiveKit neither configures nor activates it, and
/// its audio engine runs only while it is active.
@MainActor
enum CallSound {
    private static var ready = false
    private static var isActive = false

    /// Before the first call and not as the app starts: it makes all of WebRTC.
    static func setUp() {
        guard !ready else { return }
        ready = true
        // LiveKit's own lines name rooms, people and addresses.
        LiveKitSDK.disableLogging()
        holdTrials()
        AudioManager.shared.capturePostProcessingDelegate = VoiceGate.shared
        TestSignals.shared?.takeSound()
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        active(isActive)
    }

    /// The user answered whether the app may record.
    static func again() { if isActive { active(true) } }

    static func active(_ on: Bool) {
        isActive = on
        guard ready, TestSignals.shared?.makesNoSound != false else { return }
        TestSignals.shared?.keepAwake(on)
        do {
            // Without the user's leave for the microphone the others are still heard: to ask for
            // both would fail for both.
            let records = CallMedia.pretends || AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
            try AudioManager.shared.setEngineAvailability(
                on ? AudioEngineAvailability(isInputAvailable: records, isOutputAvailable: true) : .none
            )
            // Off the screen the sound is what keeps the app running.
            let app = UIApplication.shared
            let left = !on && app.applicationState == .background ? ", \(Int(min(app.backgroundTimeRemaining, 9_999))) s left off the screen" : ""
            log(on ? "the call's sound runs" : "the call's sound rests\(left)")
        } catch {
            log("the call's sound did not follow the system")
        }
    }

    /// LiveKit 2.21 puts the DTLS handshake into the first packets
    /// (`WebRTC-IceHandshakeDtls`), and says so to WebRTC once in a process.
    /// LiveKit's servers take a first packet of 512 bytes at most over TCP,
    /// where they go when UDP is blocked or was just lost: this device would
    /// then get nobody's sound and pictures. In its place goes what keeps the
    /// smallest of a camera's three sizes when WebRTC has to make them all
    /// smaller. LiveKit offers no way, so the one method it says it with says
    /// ours. The same as in Android's `OwnCall.kt`.
    private static func holdTrials() {
        let name = NSSelectorFromString("configureFieldTrials:")
        guard let factory: AnyClass = NSClassFromString("LKRTCPeerConnectionFactory"),
              let method = class_getClassMethod(factory, name) else { return log("WebRTC's trials are as LiveKit has them") }
        typealias Configure = @convention(c) (AnyClass, Selector, NSString?) -> Void
        let configure = unsafeBitCast(method_getImplementation(method), to: Configure.self)
        let own: @convention(block) (AnyClass, NSString?) -> Void = { it, _ in
            configure(it, name, "WebRTC-LegacySimulcastLayerLimit/Disabled/")
        }
        method_setImplementation(method, imp_implementationWithBlock(own))
    }
}
