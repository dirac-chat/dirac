import Foundation

/// Whether what the microphone and the camera give may leave this device,
/// asked for every piece of it. LiveKit puts the encryption on what it
/// publishes only afterwards, and publishes anew by itself, also when the
/// media server says so: nothing it tells comes early enough to turn a track
/// off before. But it forgets what was published before it publishes again.
/// So the gate looks at what is published now, and opens only for the very
/// publication whose encryption said that it works.
///
/// Nobody but the app opens it: not LiveKit, and no word of a server's.
final class Gate: @unchecked Sendable {
    enum Kind: CaseIterable, Sendable { case voice, picture }

    private let encrypted: Bool
    private let published: @Sendable (Kind) -> [AnyObject]
    private let lock = NSLock()
    private var on: Set<Kind> = []
    /// Kept as they are, so that no later one can be taken for one of them.
    private var secured: [ObjectIdentifier: AnyObject] = [:]
    private var over = false

    /// `published` gives what is published of a kind at this moment, on any
    /// thread.
    init(encrypted: Bool, published: @escaping @Sendable (Kind) -> [AnyObject]) {
        self.encrypted = encrypted
        self.published = published
    }

    /// What the user has on. What is off is silent and dark at once, whatever
    /// LiveKit is busy with.
    func turn(_ kind: Kind, _ on: Bool) {
        lock.withLock { if on { self.on.insert(kind) } else { self.on.remove(kind) } }
    }

    /// Whether the encryption of a publication works.
    func secure(_ publication: AnyObject, _ works: Bool) {
        lock.withLock { secured[ObjectIdentifier(publication)] = works ? publication : nil }
    }

    func isSecured(_ publication: AnyObject) -> Bool {
        !encrypted || lock.withLock { secured[ObjectIdentifier(publication)] != nil }
    }

    func isOpen(_ kind: Kind) -> Bool {
        let now = published(kind)
        return lock.withLock {
            guard !over, on.contains(kind), !now.isEmpty else { return false }
            return !encrypted || now.allSatisfy { secured[ObjectIdentifier($0)] != nil }
        }
    }

    /// The connection ends: never open again.
    func close() {
        lock.withLock {
            over = true
            secured = [:]
        }
    }
}
