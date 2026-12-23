package app.tauri.sharetarget

/**
 * The text of a share as the page takes it. The sending app may give any
 * `CharSequence`, text with its formatting among them, and with several
 * things at once a list of texts: Android's `getStringExtra` answers null
 * for each of these, and the share would be lost.
 */
object ShareText {
    /** The words in `extra`, what the intent holds as its text; null for none. */
    fun of(extra: Any?): String? {
        val text = when (extra) {
            is CharSequence -> extra.toString()
            is List<*> -> extra.filterIsInstance<CharSequence>().filter { it.isNotEmpty() }.joinToString("\n")
            else -> return null
        }
        return text.ifEmpty { null }
    }
}
