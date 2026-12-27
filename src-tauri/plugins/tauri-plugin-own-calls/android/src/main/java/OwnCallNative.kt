package chat.dirac.owncalls

import androidx.annotation.Keep

// The backend's side of a call (backend/host-tauri/src/own_call.rs).
@Keep
object OwnCallNative {
  // What the backend tells, on threads of its own and in order. The lists
  // of names are JSON arrays.
  @Keep
  interface Hears {
    // A connection by its number; one of them is where this device publishes.
    // `elsewhere`: somebody else names it, so public addresses only.
    fun connect(
      server: Int, url: String, token: String, publish: Boolean, encrypted: Boolean, elsewhere: Boolean
    )
    fun close(server: Int)
    fun ownKey(index: Int, key: ByteArray)
    fun useOwnKey(index: Int)
    fun peerKey(identities: String, index: Int, key: ByteArray)
    // Who publishes at that server, by every name it may give them.
    fun peers(server: Int, identities: String)
    // Everybody in the call, this device too, in the order they came: a JSON
    // array of {userId, deviceId, own, hand, names}.
    fun people(all: String)
    // Whether the others are rung now, and nobody has come yet.
    fun ringing(on: Boolean)
    // `from` is the user and the device: "user|device".
    fun reaction(from: String, emoji: String)
    fun step(what: String)
    // `code` is empty where the call was hung up.
    fun ended(why: String, code: String)
  }

  init {
    System.loadLibrary("dirac_lib")
  }

  // `begin`: {video, ring?: "ring" | "notification", answering?, launch?}, as
  // `own_call::Begin` has it.
  @JvmStatic external fun start(account: String, room: String, begin: String, hears: Hears): Long

  // Whether an address, in its bytes, is on the public internet.
  @JvmStatic external fun isPublic(address: ByteArray): Boolean

  @JvmStatic external fun connected(call: Long, server: Int)

  // That connection is gone for good: `connect` follows, with another number.
  @JvmStatic external fun lost(call: Long, server: Int)

  @JvmStatic external fun hand(call: Long, up: Boolean)

  @JvmStatic external fun react(call: Long, emoji: String, name: String)

  // Leaves: `ended` follows.
  @JvmStatic external fun hangUp(call: Long)

  @JvmStatic external fun close(call: Long)
}
