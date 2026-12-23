package chat.dirac.notifications

/**
 * Where a channel finds its sound. Android keeps the address for as long as
 * the channel exists, over every update of the app, so it names the sound:
 * a number would be the sound's in one build only, and in a later one can be
 * another's, or nothing's.
 */
internal object ChannelSound {
  /** The address of the resource `name` of the kind `type` (`raw`) in `app`. */
  fun address(app: String, type: String, name: String): String = "android.resource://$app/$type/$name"
}
