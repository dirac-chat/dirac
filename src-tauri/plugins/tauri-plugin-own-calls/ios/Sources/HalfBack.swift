/// Tells a connection that came back only in part: LiveKit counts it as whole,
/// and nothing this device publishes or turns on reaches the server any more,
/// for as long as it is kept. As Android's `HalfBack.kt`. A microphone that gives nothing cannot be published either, and
/// is no fault of the connection: whoever asks leaves it out.
struct HalfBack {
    private var deaf = 0
    private var last = 0
    private var times = 0

    /// Once a second, while LiveKit counts the connection as whole: whether the
    /// server can be told anything, and how much of what is on is not published.
    /// True when the connection is to be given up.
    /// One after the other is published, so each that comes gives the rest its
    /// time.
    mutating func look(signals: Bool, missing: Int) -> Bool {
        deaf = signals ? 0 : deaf + 1
        times = missing == 0 || missing < last ? 0 : times + 1
        last = missing
        return deaf >= Self.deafTimes || times >= Self.times
    }

    /// The network is away, or LiveKit is at it: it may come back by itself.
    mutating func anew() {
        deaf = 0
        last = 0
        times = 0
    }

    /// LiveKit needs less than a second to begin anew.
    static let deafTimes = 4

    /// LiveKit gives a microphone five seconds for its first sound, and on a
    /// busy device it took three times that.
    static let times = 20
}
