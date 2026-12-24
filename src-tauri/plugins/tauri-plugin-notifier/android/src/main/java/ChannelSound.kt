package chat.dirac.notifications

/**
 * Where a channel finds its sound. Android keeps the address for as long as
 * the channel exists, over every update of the app, so it names the sound:
 * a number would be the sound's in one build only, and in a later one can be
 * another's, or nothing's.
 *
 * Only a new install gets this address. A channel an earlier version made
 * keeps the number it was made with (2.0.0-alpha.20 and before), also once
 * deleted and made again: Android takes no other sound for its ID. For those
 * phones `raw/dirac_message` and `raw/dirac_invite` have to keep their
 * numbers in a release, or the channels need new IDs.
 */
internal object ChannelSound {
  /** The address of the resource `name` of the kind `type` (`raw`) in `app`. */
  fun address(app: String, type: String, name: String): String = "android.resource://$app/$type/$name"
}
