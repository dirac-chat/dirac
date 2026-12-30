import Foundation

/// When a thread came round, which a test has it do all the time, and how long it
/// had worked by then. The last turn alone says too little: after a standstill it
/// comes just before whatever else waited.
struct Turns {
    private var all: [(at: TimeInterval, worked: TimeInterval)] = []

    mutating func turn(at: TimeInterval, worked: TimeInterval = 0) {
        all.append((at, worked))
        if let old = all.lastIndex(where: { $0.at < at - 5 }) { all.removeFirst(old) }
    }

    /// The longest way from one turn to the next in the second before `end`, with
    /// the way it is on then; how long before `end` that was over (0: not yet), and
    /// how much of it the thread was at work.
    func longest(until end: TimeInterval, worked: TimeInterval = 0) -> (took: TimeInterval, ended: TimeInterval, worked: TimeInterval) {
        let turns = all.filter { $0.at <= end } + [(end, worked)]
        return zip(turns, turns.dropFirst())
            .filter { $1.at > end - 1 }
            .map { ($1.at - $0.at, end - $1.at, $1.worked - $0.worked) }
            .max { $0.0 < $1.0 } ?? (0, 0, 0)
    }
}
