package chat.dirac.owncalls

// Tells a connection that receives and does not send from one whose network
// is away, which does neither and may come back by itself. LiveKit 2.32 can
// lose an offer while the network is away, and then waits 20 s before it
// connects anew: until then nobody hears this device, and it does not know.
internal class HalfDead {
  private var times = 0
  // The way out was up. Until then it is only being made, which takes long on
  // a slow network, and LiveKit sees to it.
  private var sent = false

  // The connection is made anew.
  fun anew() {
    sent = false
    times = 0
  }

  // Once a second: whether the way out and the way in are up, null for one
  // that is not there. True when the connection is to be given up.
  fun look(sends: Boolean?, receives: Boolean?): Boolean {
    sent = sent || sends == true
    times = if (sent && sends == false && receives == true) times + 1 else 0
    return times >= TIMES
  }

  companion object {
    const val TIMES = 4
  }
}
