package chat.dirac.calls

/**
 * The call the page is in, as it tells it. [id] names it for as long as it
 * goes on, also through a reconnect. [since] is when it connected, in
 * milliseconds since the epoch; null until then.
 */
internal data class OngoingCall(
  val id: String,
  val account: String,
  val roomId: String,
  /** The room, or the person of a direct chat, as the page names it. */
  val name: String,
  val direct: Boolean,
  val muted: Boolean,
  val camera: Boolean,
  val since: Long?,
)
