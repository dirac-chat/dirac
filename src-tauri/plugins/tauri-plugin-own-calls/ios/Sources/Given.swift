/// What the connections of a call give under a name, such as somebody's
/// picture. Each takes away only what it gave itself: another media server may
/// know somebody by the same name, or have them now.
struct Given<T: AnyObject> {
    private var all: [String: [(by: UInt32, one: T)]] = [:]

    /// The last that was given, while it is.
    subscript(name: String) -> T? { all[name]?.last?.one }

    /// True when that is another one now.
    @discardableResult mutating func give(_ name: String, by: UInt32, _ one: T?) -> Bool {
        let before = self[name]
        var given = all[name] ?? []
        if let one, let at = given.firstIndex(where: { $0.by == by }) {
            given[at].one = one
        } else if let one {
            given.append((by, one))
        } else {
            given.removeAll { $0.by == by }
        }
        all[name] = given.isEmpty ? nil : given
        return self[name] !== before
    }

    /// Takes away all that `by` gave; true when anything changed.
    mutating func drop(_ by: UInt32) -> Bool {
        var changed = false
        for name in Array(all.keys) where give(name, by: by, nil) { changed = true }
        return changed
    }
}
