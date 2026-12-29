/// Does for each thing what is wanted of it one at a time. What is asked for
/// while that is under way is done after it, once, by what is wanted then; and
/// what fails is tried again. LiveKit refuses to tell the server of a picture
/// while it still does, and a word that is lost there would keep it away.
@MainActor
final class InTurn<Thing: Hashable & Sendable> {
    private struct Asked { var again = false, more = true }

    private var asked: [Thing: Asked] = [:]
    private var over = false
    private let pause: UInt64

    init(pause: UInt64 = 500_000_000) { self.pause = pause }

    /// `act` says whether it came to it, or there is nothing to do any more. It
    /// is given whether to do it also where nothing seems to have changed.
    func ask(_ thing: Thing, again: Bool = false, _ act: @escaping @MainActor (Bool) async -> Bool) {
        guard asked[thing] == nil else {
            asked[thing]?.more = true
            if again { asked[thing]?.again = true }
            return
        }
        asked[thing] = Asked(again: again)
        Task {
            while !over, let now = asked[thing], now.more {
                asked[thing] = Asked(more: false)
                guard await !act(now.again), !over else { continue }
                asked[thing]?.more = true
                if now.again { asked[thing]?.again = true }
                try? await Task.sleep(nanoseconds: pause)
            }
            asked[thing] = nil
        }
    }

    func close() { over = true }
}
