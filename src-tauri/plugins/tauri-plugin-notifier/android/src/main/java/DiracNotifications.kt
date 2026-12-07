package chat.dirac.notifications

import android.content.Context

/**
 * Dirac's system notifications on Android.
 *
 * The backend's notifier (`backend/host-tauri/src/notifier`) decides what is
 * shown and calls [post] and [cancel] over JNI. Every call takes the
 * application context and none needs an activity, so a backend started
 * without the app on screen notifies too.
 */
object DiracNotifications {
  // Channel IDs are permanent: once a channel exists on a phone, its sound
  // and importance belong to the user, and only a new ID changes them.
  const val CHANNEL_DIRECT = "messages_direct"
  const val CHANNEL_MENTIONS = "messages_mentions"
  const val CHANNEL_ROOMS = "messages_rooms"
  const val CHANNEL_SILENT = "messages_silent"
  const val CHANNEL_INVITATIONS = "invitations"
  const val CHANNEL_CALLS = "calls"
  const val CHANNEL_BACKGROUND = "background"

  /** The action of the intent a tap on a notification sends to the activity. */
  const val ACTION_OPEN = "chat.dirac.action.OPEN_NOTIFICATION"
  const val EXTRA_ACCOUNT = "chat.dirac.extra.ACCOUNT"
  const val EXTRA_ROOM_ID = "chat.dirac.extra.ROOM_ID"
  const val EXTRA_EVENT_ID = "chat.dirac.extra.EVENT_ID"
  /** `room` or `invites`. */
  const val EXTRA_OPENS = "chat.dirac.extra.OPENS"

  /** Creates Dirac's notification channels; cheap once they exist. */
  @JvmStatic
  fun ensureChannels(context: Context) {
  }

  /** Shows or replaces one notification, as the backend's notifier asks. */
  @JvmStatic
  fun post(context: Context, json: String): Boolean = false

  /** Removes notifications: `{"account"?, "roomId"?, "invites"?}`. */
  @JvmStatic
  fun cancel(context: Context, json: String) {
  }

  /** Whether one of the app's activities is on screen now. */
  @JvmStatic
  fun foreground(): Boolean = false

  /** `{"permission", "enabled", "blocked"}`, for Settings. */
  @JvmStatic
  fun state(context: Context): String = "{}"
}
