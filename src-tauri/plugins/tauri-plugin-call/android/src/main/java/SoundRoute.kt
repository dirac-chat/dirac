package chat.dirac.calls

/** A place the sound of a call can go. [id] is Android's, new each time a headset connects. */
internal data class Output(val id: Int, val kind: Kind, val name: String? = null) {
  enum class Kind(val wire: String) {
    EARPIECE("earpiece"),
    SPEAKER("speaker"),
    WIRED("wired"),
    BLUETOOTH("bluetooth");

    val headset get() = this == WIRED || this == BLUETOOTH
  }
}

/**
 * Where the sound of a call goes, of what there is.
 *
 * A headset wins, the one connected last. Without one a voice call in a
 * direct chat is on the earpiece, as a phone call is, and every other on the
 * speaker, as is any where there is no earpiece. What the user chose holds
 * for the call, also when the camera goes on or off; a headset connected
 * after that takes over, and the choice is back once it is gone.
 */
internal class SoundRoute {
  var outputs: List<Output> = emptyList()
    private set
  private var chosen: Output? = null

  /** Headsets connected since the user chose, the latest last. */
  private val later = mutableListOf<Int>()

  /** What there is now; [initial] is what was there as the call began. */
  fun available(now: List<Output>, initial: Boolean = false) {
    val before = outputs.map { it.id }.toSet()
    val ids = now.map { it.id }.toSet()
    later.retainAll(ids)
    if (!initial) now.filter { it.kind.headset && it.id !in before }.forEach { later.add(it.id) }
    outputs = now
  }

  /** The user chose; whether it is there. */
  fun choose(id: Int): Boolean {
    chosen = outputs.firstOrNull { it.id == id } ?: return false
    later.clear()
    return true
  }

  /** What was chosen, to go back to when Android does not take the next choice. */
  fun copyOfChoice(): Pair<Output?, List<Int>> = chosen to later.toList()

  fun restore(choice: Pair<Output?, List<Int>>) {
    chosen = choice.first
    later.clear()
    later.addAll(choice.second)
  }

  /** Where the sound goes; null where nothing is to be had. */
  fun pick(call: OngoingCall): Output? {
    later.lastOrNull()?.let { id -> outputs.firstOrNull { it.id == id } }?.let { return it }
    chosen?.let { choice -> same(choice)?.let { return it } }
    of(Output.Kind.WIRED)?.let { return it }
    of(Output.Kind.BLUETOOTH)?.let { return it }
    if (call.direct && !call.camera) of(Output.Kind.EARPIECE)?.let { return it }
    return of(Output.Kind.SPEAKER) ?: outputs.firstOrNull()
  }

  /** The choice, or the phone's own part of that kind, whose ID may change. */
  private fun same(choice: Output) =
    outputs.firstOrNull { it.id == choice.id } ?: if (choice.kind.headset) null else of(choice.kind)

  private fun of(kind: Output.Kind) = outputs.firstOrNull { it.kind == kind }
}
