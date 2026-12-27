/// What a call makes of a line to its media server that is torn. It outlives
/// each connection. The same rules as on Android.
struct Torn {
    private var times = 0

    /// A connection torn before anything of this device got out is given up for
    /// a new one: the server soon forgets it, also after LiveKit took it up
    /// again. Not without end: on a line that goes on breaking, whoever is there
    /// at least hears the others while LiveKit tries by itself.
    mutating func givesUp() -> Bool {
        times += 1
        return times <= Self.times
    }

    mutating func gotOut() { times = 0 }

    static let times = 3
}

/// Whether something the user has on reaches nobody since the line was away.
/// LiveKit takes it up again and calls itself connected meanwhile.
struct KeptBack {
    private(set) var on = false
    private var began = false

    /// `whole`: the line is there and LiveKit not at it. `out`: all that is on
    /// gets out, or nothing is on. Until the first connection nothing is kept
    /// back: the call only begins.
    mutating func look(whole: Bool, out: Bool) {
        if whole { began = true }
        if out { on = false } else if began, !whole { on = true }
    }
}
