import Foundation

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
    private var wasOn = false

    /// It was told as often as it is, and still has it otherwise.
    var stubborn: Bool { times > Self.last }

    /// Four times a second: whether it can be told anything, whether the user has
    /// it on, and whether the server has it otherwise.
    mutating func look(signals: Bool, on: Bool, differs: Bool) -> Then {
        // What the user just did the server is only being told.
        if on != wasOn { times = 0 }
        wasOn = on
        // At once when the line is back; else its answer may only be on its way.
        guard signals else {
            times = Self.first - 1
            return .nothing
        }
        times = differs ? times + 1 : 0
        if [Self.first, Self.second, Self.last].contains(times) { return .tellAgain }
        if times == Self.over { return .giveUp }
        // Where that is not to be, the server may still listen later.
        return times > Self.over && (times - Self.over) % Self.later == 0 ? .tellAgain : .nothing
    }

    // After 1, 3 and 6 seconds, and 4 more for an answer on a slow network.
    static let first = 4
    static let second = 12
    static let last = 24
    static let over = 40
    static let later = 40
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

/// Whether sound and pictures have had a way in this call. Until then it is still
/// connecting, also when the others are heard already; what comes later is a loss.
struct Arrival {
    private(set) var yes = false

    /// `connected`: the media server is there, and with it the way in. `on`: the
    /// user has something on. `out`: something of that has got out, which it does
    /// only over a way that stands. Who has nothing on has come as far as anybody
    /// by being connected.
    mutating func look(connected: Bool, on: Bool, out: Bool) {
        if connected, !on || out { yes = true }
    }
}

/// Whether a call takes another connection because what is on does not get out. Each
/// time the others fall silent here for a moment. So after three in a row it does
/// only now and then: LiveKit asks a server that never answered nothing more on the
/// same one, and a server that was ill can be well again.
struct Another {
    private var times = 0
    private var last: TimeInterval = 0

    /// `now`: the system's uptime.
    mutating func isDue(_ now: TimeInterval) -> Bool {
        guard times < Torn.times || now - last >= Self.rest else { return false }
        times += 1
        last = now
        return true
    }

    /// All that is on got out, or the user did something else.
    mutating func anew() { times = 0 }

    static let rest: TimeInterval = 120
}

/// Whether something has been on for too long without getting out on this connection,
/// though the line is there: somebody turned it on while the way out did not stand.
struct Stuck {
    private var times: [Gate.Kind: Int] = [:]
    /// Looks in a row at which the line was whole.
    private var whole = 0
    var on: Bool { times.values.contains { $0 > Self.times } }
    /// Whether it is time for another connection: on this one it may never get out.
    var isForGood: Bool { min(whole, times.values.max() ?? 0) >= Self.long }

    /// Once a second: what is on, gives something and has never got out, and
    /// whether the line is there and LiveKit not at it.
    mutating func look(_ waiting: Set<Gate.Kind>, whole: Bool) {
        times = Dictionary(uniqueKeysWithValues: waiting.map { ($0, times[$0, default: 0] + 1) })
        self.whole = whole ? self.whole + 1 : 0
    }

    /// This connection is kept for now: it has as long again.
    mutating func isKept() { whole = 0 }

    /// It got out, or was turned off: on again it has its time again.
    mutating func ends(_ kind: Gate.Kind) { times[kind] = nil }

    static let times = 5
    static let long = 20
}
