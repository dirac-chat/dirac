package app.tauri.sharetarget

/**
 * Which shared streams the app reads. It opens a stream with its own rights,
 * so a `file://` address, or a `content://` one served by the app itself,
 * would let the app that shares hand over the app's private files for the
 * user to send without knowing it. Only other apps' content is read.
 */
object ShareCheck {
    /**
     * The name the platform looks a provider up by: whatever precedes the
     * last `@` of an authority names a user and is dropped. The rest is
     * compared as it is, case and all, as the platform compares it.
     */
    fun providerName(authority: String): String = authority.substringAfterLast('@')

    /**
     * Whether a stream may be read: a `content://` address whose provider is
     * neither one of [own] by name nor, as [ownerOf] resolves it, served by
     * [ourPackage].
     */
    fun mayRead(
        scheme: String?,
        authority: String?,
        own: Set<String>,
        ourPackage: String,
        ownerOf: (String) -> String?,
    ): Boolean {
        if (scheme != "content") return false
        val name = providerName(authority ?: return false)
        if (name.isEmpty() || name in own) return false
        return ownerOf(name) != ourPackage
    }

    /**
     * Whether an address is the picture a camera took for a file input of the
     * page: wry has the camera put it into the one folder the app's file
     * provider serves (`file_paths.xml`, scripts/prepare-android.mjs).
     */
    fun isCameraPicture(scheme: String?, authority: String?, path: String?, ourPackage: String): Boolean =
        scheme == "content" && authority == "$ourPackage.fileprovider" && path?.matches(cameraPicture) == true

    private val cameraPicture = Regex("/captures/[^/]+\\.jpg")

    /** Splits a share's streams into those read and those refused. */
    fun <T> sort(streams: List<T>, mayRead: (T) -> Boolean): Pair<List<T>, List<T>> =
        streams.partition(mayRead)

    /** What the user is told of a stream refused here. */
    const val NOT_ANOTHER_APPS = "it is not a file of the app that shared it"
}
