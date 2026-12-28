import Foundation
import LiveKit

/// The keys of a call, for LiveKit, as the bytes they are: as text most of
/// them would be ruined. The settings are those MSC4195 asks for. A frame
/// without a key to it is dropped, coming or going, never sent or shown in the
/// clear.
@MainActor
final class CallKeys {
    static let options = KeyProviderOptions(
        sharedKey: false, // one key for each participant
        ratchetSalt: Data("LKFrameEncryptionKey".utf8),
        ratchetWindowSize: 0, // no ratcheting: every key comes from its sender
        uncryptedMagicBytes: Data("LK-ROCKS".utf8),
        failureTolerance: -1, // a key that failed is tried again: the right one may still come
        keyRingSize: 256,
        discardFrameWhenCryptorNotReady: true,
        keyDerivationAlgorithm: .hkdf,
        keySize: .bits128
    )

    let provider = BaseKeyProvider(options: options)
    private var own: [Int32: Data] = [:]
    /// Which numbers there are, by the name each is kept under.
    private var held: [String: Set<Int32>] = [:]
    /// This device's name at the media server it publishes at. One it only
    /// listens at may call it anything, also somebody else's name.
    private var name: String?

    func setIdentity(_ identity: String) {
        name = identity
        for (index, key) in own { setPeer(identity, index, key) }
    }

    func setOwn(_ index: Int32, _ key: Data) {
        own[index] = key
        if let name { setPeer(name, index, key) }
    }

    /// Also what is published already encrypts with it from now on.
    func useOwn(_ index: Int32) { provider.setCurrentKeyIndex(index) }

    func setPeer(_ identity: String, _ index: Int32, _ key: Data) {
        provider.setKey(keyData: key, participantId: identity, index: index)
        held[identity, default: []].insert(index)
    }

    func numbers(of identity: String) -> [Int32] { held[identity, default: []].sorted() }
}
