package chat.dirac.owncalls

import io.livekit.android.e2ee.KeyProvider
import livekit.org.webrtc.FrameCryptorFactory
import livekit.org.webrtc.FrameCryptorKeyDerivationAlgorithm

// The keys of a call, for LiveKit. Its own provider takes keys as text and
// turns them into UTF-8, which ruins most keys, so this one hands the bytes to
// WebRTC. The settings are those MSC4195 asks for. A frame without a key to it
// is dropped, coming or going, never sent or shown in the clear.
internal class CallKeys : KeyProvider {
  private var ownIndex = 0

  override val rtcKeyProvider = FrameCryptorFactory.createFrameCryptorKeyProvider(
    false, // one key for each participant
    "LKFrameEncryptionKey".toByteArray(),
    0, // no ratcheting: every key comes from its sender
    "LK-ROCKS".toByteArray(),
    -1, // a key that failed is tried again: the right one may still come
    SLOTS,
    true, // drop what cannot be encrypted or decrypted
    FrameCryptorKeyDerivationAlgorithm.HKDF,
    128
  )

  private val own = OwnKeys(rtcKeyProvider::setKey)

  @Synchronized
  fun setIdentity(identity: String, publishes: Boolean) = own.named(identity, publishes)

  @Synchronized
  fun setOwn(index: Int, key: ByteArray) = own.set(index, key)

  @Synchronized
  fun useOwn(index: Int) {
    ownIndex = index
  }

  fun setPeer(identity: String, index: Int, key: ByteArray) {
    rtcKeyProvider.setKey(identity, index, key)
  }

  // LiveKit asks this once, when a track is published.
  @Synchronized
  override fun getLatestKeyIndex(participantId: String): Int =
    if (participantId == own.name) ownIndex else 0

  override fun setSifTrailer(trailer: ByteArray) = rtcKeyProvider.setSifTrailer(trailer)

  // What a call never uses.
  override var enableSharedKey: Boolean
    get() = false
    set(_) {}

  override fun setSharedKey(key: String, keyIndex: Int?) = false
  override fun setKey(key: String, participantId: String?, keyIndex: Int?) {}
  override fun ratchetSharedKey(keyIndex: Int?) = ByteArray(0)
  override fun exportSharedKey(keyIndex: Int?) = ByteArray(0)
  override fun ratchetKey(participantId: String, keyIndex: Int?) = ByteArray(0)
  override fun exportKey(participantId: String, keyIndex: Int?) = ByteArray(0)

  companion object {
    const val SLOTS = 256
  }
}
