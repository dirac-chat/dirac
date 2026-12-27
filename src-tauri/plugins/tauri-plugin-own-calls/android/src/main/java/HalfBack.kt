package chat.dirac.owncalls

/**
 * Tells a connection that came back only in part. LiveKit 2.32 publishes anew
 * as the last step of coming back, and does not take note of a loss in the
 * middle of it. After that it can have no signalling for good, with which
 * nothing this device switches on or publishes reaches anybody, or wait 20 s
 * for an answer nobody gives and then forget a track.
 */
internal class HalfBack {
  private var deaf = 0
  private var last = 0
  private var times = 0

  /**
   * Once a second, while the server is known to be there and LiveKit counts the connection as
   * whole: whether the signalling is there or being brought back, and how much of what is on is
   * not published. True when the connection is to be given up. One after the other is published, so each that comes
   * gives the rest its time.
   */
  fun look(signals: Boolean, missing: Int): Boolean {
    deaf = if (signals) 0 else deaf + 1
    times = if (missing == 0 || missing < last) 0 else times + 1
    last = missing
    return deaf >= DEAF_TIMES || times >= TIMES
  }

  /** The network is away, or LiveKit is at it: it may come back by itself. */
  fun anew() {
    deaf = 0
    last = 0
    times = 0
  }

  companion object {
    /** LiveKit needs less than a second to begin anew. */
    const val DEAF_TIMES = 4

    /** Publishing takes a second or two, and on a slow network four. */
    const val TIMES = 8
  }
}
