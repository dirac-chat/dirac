import Foundation

/// Whether what the microphone and the camera of one connection give may leave
/// this device, asked for every piece of it: only while the user has them on.
/// That it leaves encrypted is not decided here: whatever sends it is
/// encrypted from the moment it is made (`livekit.patch`).
///
/// Nobody but the app opens it: not LiveKit, and no word of a server's.
final class Gate: @unchecked Sendable {
    enum Kind: CaseIterable, Sendable { case voice, picture }

    private let lock = NSLock()
    private var on: Set<Kind> = []
    private var over = false

    /// What the user has on. What is off is silent and dark at once, whatever
    /// LiveKit is busy with.
    func turn(_ kind: Kind, _ on: Bool) {
        lock.withLock { if on { self.on.insert(kind) } else { self.on.remove(kind) } }
    }

    func isOpen(_ kind: Kind) -> Bool { !Hush.shared.holds(kind) && lock.withLock { !over && on.contains(kind) } }

    /// The connection ends: never open again.
    func close() { lock.withLock { over = true } }
}

/// What the user just turned off, from when the app is told and on whatever
/// thread that is: the call itself does it in its turn on the main one, which
/// can be busy for seconds. The page's word comes on the main thread as well, so
/// it waits while that hangs; the system's call screen has a queue of its own.
/// Whoever begins this ends it once the call has, or there is none.
final class Hush: @unchecked Sendable {
    static let shared = Hush()

    private let lock = NSLock()
    private var held: [Gate.Kind: (count: Int, since: TimeInterval)] = [:]

    func holds(_ kind: Gate.Kind) -> Bool { lock.withLock { held[kind] != nil } }

    /// When the first of what still holds one of `kinds` began, by the system's uptime.
    func since(_ kinds: Set<Gate.Kind>) -> TimeInterval? { lock.withLock { kinds.compactMap { held[$0]?.since }.min() } }

    func begin(_ kinds: Set<Gate.Kind>) {
        let now = ProcessInfo.processInfo.systemUptime
        lock.withLock { for kind in kinds { held[kind, default: (count: 0, since: now)].count += 1 } }
    }

    /// An end without its beginning is nothing: it takes none from the next one.
    func end(_ kinds: Set<Gate.Kind>) {
        lock.withLock {
            for kind in kinds {
                guard let one = held[kind] else { continue }
                held[kind] = one.count > 1 ? (count: one.count - 1, since: one.since) : nil
            }
        }
    }

    /// What the page's word `what` takes away. To turn on may take its time.
    static func taken(by what: String, on: Bool) -> Set<Gate.Kind> {
        switch (what, on) {
        case ("microphone", false), ("sound", false): [.voice]
        case ("camera", false): [.picture]
        case ("hold", true), ("hangUp", _), ("close", _): [.voice, .picture]
        default: []
        }
    }

    /// The same for a word from outside the page (`OwnCalls.system`).
    static func taken(outside what: String) -> Set<Gate.Kind> {
        switch what {
        case "mute": [.voice]
        case "hold", "end": [.voice, .picture]
        default: []
        }
    }
}

/// The one microphone there is for all connections: WebRTC gives its sound to
/// each that publishes. So it is silent while there are two of them, until the
/// one that ends is gone.
final class OneVoice: @unchecked Sendable {
    private let lock = NSLock()
    private var gates: [Gate] = []

    func enter(_ gate: Gate) { lock.withLock { gates.append(gate) } }

    /// Its connection is gone, and carries nothing any more. False when it was
    /// told before.
    @discardableResult
    func leave(_ gate: Gate) -> Bool {
        lock.withLock {
            let before = gates.count
            gates.removeAll { $0 === gate }
            return gates.count < before
        }
    }

    var isOpen: Bool {
        let all = lock.withLock { gates }
        return all.count == 1 && all[0].isOpen(.voice)
    }
}
