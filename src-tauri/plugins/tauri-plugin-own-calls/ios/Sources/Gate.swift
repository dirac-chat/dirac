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

    func isOpen(_ kind: Kind) -> Bool { lock.withLock { !over && on.contains(kind) } }

    /// The connection ends: never open again.
    func close() { lock.withLock { over = true } }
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
