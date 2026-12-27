package chat.dirac.owncalls

// This device's own keys, under the name it has at the media server it
// publishes at. One it only listens at may call it anything, also somebody
// else's name, and that says nothing about its keys.
internal class OwnKeys(private val give: (String, Int, ByteArray) -> Unit) {
  private val keys = HashMap<Int, ByteArray>()
  var name: String? = null
    private set

  fun named(name: String, publishes: Boolean) {
    if (!publishes) return
    this.name = name
    for ((index, key) in keys) give(name, index, key)
  }

  fun set(index: Int, key: ByteArray) {
    keys[index] = key
    name?.let { give(it, index, key) }
  }
}
