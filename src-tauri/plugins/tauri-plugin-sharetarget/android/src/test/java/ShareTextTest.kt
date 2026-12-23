package app.tauri.sharetarget

import org.junit.Assert.assertEquals
import org.junit.Test

class ShareTextTest {
  // An app that shares text with its formatting gives no plain string.
  @Test
  fun textWithFormattingIsTakenAsItsWords() {
    val formatted: CharSequence = StringBuilder("See you at eight")
    assertEquals("See you at eight", ShareText.of(formatted))
    assertEquals("https://example.org/", ShareText.of("https://example.org/"))
  }

  // Several things shared at once come with a list of texts.
  @Test
  fun severalTextsAreOneWithALineForEach() {
    assertEquals("one\ntwo", ShareText.of(listOf("one", null, "", StringBuilder("two"))))
  }

  @Test
  fun whatIsNoTextIsNone() {
    for (nothing in listOf(null, "", 7, listOf(7), emptyList<String>())) {
      assertEquals(null, ShareText.of(nothing))
    }
  }
}
