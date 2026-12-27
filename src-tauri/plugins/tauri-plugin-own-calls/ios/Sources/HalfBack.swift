/// Tells a connection that came back only in part: LiveKit counts it as whole,
/// and nothing this device publishes reaches the server any more, for as long
/// as it is kept. As Android's `HalfBack.kt`, but for the signalling, which
/// LiveKit for iOS does not show: a loss of that is noticed by what cannot be
/// published. A microphone that gives nothing cannot be published either, and
/// is no fault of the connection: whoever asks leaves it out.
struct HalfBack {
    private var last = 0
    private var times = 0

    /// Once a second, while LiveKit counts the connection as whole: how much of
    /// what is on is not published. True when the connection is to be given up.
    /// One after the other is published, so each that comes gives the rest its
    /// time.
    mutating func look(missing: Int) -> Bool {
        times = missing == 0 || missing < last ? 0 : times + 1
        last = missing
        return times >= Self.times
    }

    /// The network is away, or LiveKit is at it: it may come back by itself.
    mutating func anew() {
        last = 0
        times = 0
    }

    /// LiveKit gives a microphone five seconds for its first sound, and on a
    /// busy device it took three times that.
    static let times = 20
}
