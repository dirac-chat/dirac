package chat.dirac.owncalls

// What the connections of a call give under a name, such as somebody's
// picture. Each takes away only what it gave itself: another media server may
// know somebody by the same name, or have them now.
internal class Given<T : Any> {
  private val all = HashMap<String, LinkedHashMap<Int, T>>()

  // The last that was given, while it is.
  operator fun get(name: String): T? = all[name]?.values?.lastOrNull()

  val names: Set<String> get() = all.keys.toSet()

  // True when that is another one now.
  fun give(name: String, by: Int, one: T?): Boolean {
    val before = get(name)
    if (one != null) all.getOrPut(name) { LinkedHashMap() }[by] = one
    else all[name]?.let {
      it.remove(by)
      if (it.isEmpty()) all.remove(name)
    }
    return get(name) !== before
  }

  // Takes away all that `by` gave; the names that changed.
  fun drop(by: Int): Set<String> = names.filterTo(HashSet()) { give(it, by, null) }
}
