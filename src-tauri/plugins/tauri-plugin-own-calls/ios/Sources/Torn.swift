/// How often in a row a call gives a connection up for one reason. Each time the
/// others fall silent here for a moment, so where a new one does not help
/// either, the last is kept while LiveKit tries by itself: who cannot be heard
/// still hears.
struct Torn {
    private var times = 0

    mutating func givesUp() -> Bool {
        times += 1
        return times <= Self.times
    }

    /// It helped, or the user did something else.
    mutating func anew() { times = 0 }

    static let times = 3
}

/// Whether the media server has a track as the user has it. What it is told
/// while the line is away is lost, and a server can hear it and do nothing. The
/// same rule and times as Android's `Told.kt`.
struct Told {
    enum Then { case nothing, tellAgain, giveUp }

    /// Looks in a row at which the server had it otherwise.
    private var times = 0

    /// It was told as often as it is, and still has it otherwise.
    var stubborn: Bool { times > Self.last }

    /// Four times a second: whether it can be told anything, and whether it has
    /// it otherwise.
    mutating func look(signals: Bool, differs: Bool) -> Then {
        // At once when the line is back; else its answer may only be on its way.
        guard signals else {
            times = Self.first - 1
            return .nothing
        }
        times = differs ? times + 1 : 0
        if [Self.first, Self.second, Self.last].contains(times) { return .tellAgain }
        return times == Self.over ? .giveUp : .nothing
    }

    // After 1, 3 and 6 seconds, and 4 more for an answer on a slow network.
    static let first = 4
    static let second = 12
    static let last = 24
    static let over = 40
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
