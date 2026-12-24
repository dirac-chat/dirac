package app.tauri.sharetarget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareCheckTest {
    private val us = "chat.dirac.dev"
    private val own = setOf("$us.fileprovider")
    private val owners = mapOf("$us.fileprovider" to us, "$us.hidden" to us, "media" to "com.example.media")

    private fun mayRead(scheme: String?, authority: String?) =
        ShareCheck.mayRead(scheme, authority, own, us) { owners[it] }

    @Test
    fun another_app_s_content_is_read() {
        assertTrue(mayRead("content", "media"))
        assertTrue(mayRead("content", "com.example.unknown"))
    }

    @Test
    fun files_and_unnamed_providers_are_refused() {
        assertFalse(mayRead("file", ""))
        assertFalse(mayRead("FILE", ""))
        assertFalse(mayRead(null, "media"))
        assertFalse(mayRead("content", null))
        assertFalse(mayRead("content", ""))
        assertFalse(mayRead("content", "0@"))
    }

    @Test
    fun the_app_s_own_provider_is_refused_however_it_is_written() {
        assertFalse(mayRead("content", "$us.fileprovider"))
        // The platform drops a user before the last `@` when it looks the provider up.
        assertFalse(mayRead("content", "0@$us.fileprovider"))
        assertFalse(mayRead("content", "10@$us.fileprovider"))
        assertFalse(mayRead("content", "a@b@$us.fileprovider"))
        // A provider the app serves under a name the check does not list.
        assertFalse(mayRead("content", "$us.hidden"))
        assertFalse(mayRead("content", "0@$us.hidden"))
    }

    @Test
    fun the_camera_s_picture_is_told_from_everything_else_of_the_app() {
        val own = "$us.fileprovider"
        fun picture(scheme: String?, authority: String?, path: String?) =
            ShareCheck.isCameraPicture(scheme, authority, path, us)
        assertTrue(picture("content", own, "/captures/JPEG_20260102_030405_123456.jpg"))
        assertFalse(picture("file", own, "/captures/JPEG_1.jpg"))
        assertFalse(picture("content", "0@$own", "/captures/JPEG_1.jpg"))
        assertFalse(picture("content", "com.example.fileprovider", "/captures/JPEG_1.jpg"))
        for (path in listOf(null, "", "/captures/", "/captures/a.json", "/captures/../a.jpg", "/shares/a.jpg", "/captures/a/b.jpg")) {
            assertFalse("$path", picture("content", own, path))
        }
    }

    @Test
    fun names_are_compared_case_and_all() {
        assertEquals("$us.fileprovider", ShareCheck.providerName("10@$us.fileprovider"))
        // A name the platform would not find either is not the app's.
        assertTrue(mayRead("content", "CHAT.DIRAC.DEV.FILEPROVIDER"))
    }

    @Test
    fun a_multiple_share_keeps_the_rest_when_one_item_is_refused() {
        val streams = listOf("content" to "media", "content" to "0@$us.fileprovider", "content" to "media")
        val (kept, refused) = ShareCheck.sort(streams) { (scheme, authority) -> mayRead(scheme, authority) }
        assertEquals(listOf("content" to "media", "content" to "media"), kept)
        assertEquals(listOf("content" to "0@$us.fileprovider"), refused)
    }
}
