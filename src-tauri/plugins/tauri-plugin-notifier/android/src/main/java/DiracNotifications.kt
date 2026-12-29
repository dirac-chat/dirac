package chat.dirac.notifications

import android.Manifest
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.annotation.SuppressLint
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Dirac's system notifications on Android.
 *
 * The backend's notifier (`backend/host-tauri/src/notifier`) decides what is
 * shown and calls [post] and [cancel] over JNI. Every call takes the
 * application context and none needs an activity, so a backend started
 * without the app on screen notifies too.
 *
 * A room has one notification, a conversation that gathers its latest
 * messages; an account's invitations have one. Each account's are grouped
 * under a summary that names the account. On the lock screen a notification
 * names the room only, never what was said.
 *
 * Android draws a conversation's pictures only for a notification that names
 * a shortcut of the app: without one it shows the app's icon alone. Each
 * room told of has one ([conversation]), until it is left or its account
 * signs out ([forget]).
 */
// Every post first checks that the user lets the app notify (`allowed`).
@SuppressLint("MissingPermission")
object DiracNotifications {
  // Channel IDs are permanent: once a channel exists on a phone, its sound
  // and importance belong to the user, and only a new ID changes them.
  const val CHANNEL_DIRECT = "messages_direct"
  const val CHANNEL_MENTIONS = "messages_mentions"
  const val CHANNEL_ROOMS = "messages_rooms"
  const val CHANNEL_SILENT = "messages_silent"
  const val CHANNEL_INVITATIONS = "invitations"
  const val CHANNEL_SIGN_INS = "sign_ins"
  const val CHANNEL_CALLS = "calls"
  const val CHANNEL_BACKGROUND = "background"

  /** The action of the intent a tap on a notification sends to the activity. */
  const val ACTION_OPEN = "chat.dirac.action.OPEN_NOTIFICATION"
  const val EXTRA_ACCOUNT = "chat.dirac.extra.ACCOUNT"
  const val EXTRA_ROOM_ID = "chat.dirac.extra.ROOM_ID"
  const val EXTRA_EVENT_ID = "chat.dirac.extra.EVENT_ID"
  /** Which picture of its sender a shown message has ([mark]); none for the initial. */
  private const val EXTRA_PICTURE = "chat.dirac.extra.PICTURE"
  /** `room`, `call` (the call in it), `invites`, `verification` or `account`. */
  const val EXTRA_OPENS = "chat.dirac.extra.OPENS"
  /** Which tap this is: one taken is not taken again (`TapsTaken`). */
  const val EXTRA_TAP_ID = "chat.dirac.extra.TAP_ID"
  /** What a notification names on a lock screen that hides the rest. */
  private const val EXTRA_PUBLIC_NAME = "chat.dirac.extra.PUBLIC_NAME"
  /** Which version of a notification this is (`PostGate`). */
  private const val EXTRA_VERSION = "chat.dirac.extra.VERSION"

  /** What [post] answers: Android lists the notification. */
  const val POSTED = 1
  /** What [post] answers: Android did not take it; try again. */
  const val NOT_POSTED = 0
  /** What [post] answers: the user turned Dirac's notifications, or this kind, off. */
  const val TURNED_OFF = 2

  // Notifications are told apart by tag; the ID says the kind.
  private const val ID_ROOM = 1
  private const val ID_INVITES = 2
  private const val ID_SUMMARY = 3
  private const val ID_TEST = 4

  /** The ID of the notification a foreground service shows while it fetches pushed messages. */
  const val ID_SERVICE = 5
  private const val ID_SIGN_IN = 6

  /** Notifications that belong to no account's group, and are nothing to read. */
  private val APART = setOf(ID_SUMMARY, ID_TEST, ID_SIGN_IN, ID_CALL)

  /** The ID of a call's notifications: each that rings has a tag, the one that goes on (its foreground service's) none. */
  const val ID_CALL = 7

  private const val HELD = "Call on hold"

  /** How many messages a room's notification keeps. */
  private const val KEEP_MESSAGES = 6

  // Held for each post and removal: they go to Android one at a time, and
  // each builds on what the one before left listed.
  private val lock = Any()
  // Held for the taps, which the activity's thread hands over and takes.
  private val tapLock = Any()

  /** A notification as Android lists it. */
  private class Posted(val tag: String, val id: Int, val notification: Notification, val postTime: Long)

  private var gate: PostGate<Notification>? = null

  // Every post and removal goes through the gate, which says whether Android
  // has it: the backend takes a notification for shown, and retires the push
  // that brought it, only then.
  private fun gate(context: Context): PostGate<Notification> = gate ?: run {
    val app = context.applicationContext
    PostGate<Notification>(
      notify = { tag, id, version, notification ->
        notification.extras.putLong(EXTRA_VERSION, version)
        NotificationManagerCompat.from(app).notify(tag, id, notification)
      },
      cancel = { tag, id -> NotificationManagerCompat.from(app).cancel(tag, id) },
      listed = {
        listedNow(app).map { PostGate.Listed(it.tag ?: "", it.id, it.notification.extras.getLong(EXTRA_VERSION, -1)) }
      },
      clock = { SystemClock.elapsedRealtime() },
      sleep = { Thread.sleep(it) },
    ).also { gate = it }
  }

  private var appContext: Context? = null

  private fun taps(): TapsTaken? = appContext?.let { app ->
    val prefs = app.getSharedPreferences("chat.dirac.notifications", Context.MODE_PRIVATE)
    TapsTaken({ prefs.getString("taps_taken", null) }, { prefs.edit().putString("taps_taken", it).commit() })
  }

  private fun downgradedPushes(context: Context): DowngradedPushes {
    val prefs = context.applicationContext.getSharedPreferences("chat.dirac.notifications", Context.MODE_PRIVATE)
    return DowngradedPushes(
      { prefs.getString("downgraded_pushes", null) },
      { prefs.edit().putString("downgraded_pushes", it).commit() },
    )
  }

  /**
   * Notes a push that came at a lower priority than it was sent with
   * (Firebase's numbers for both): that it did, and when.
   */
  @JvmStatic
  fun notePushPriority(context: Context, sent: Int, came: Int) {
    if (!DowngradedPushes.lowered(sent, came)) return
    synchronized(DowngradedPushes) { downgradedPushes(context).note(System.currentTimeMillis()) }
  }

  /** The pushes noted: how many, and when the latest came. */
  internal fun notedDowngrades(context: Context): DowngradedPushes.Noted = downgradedPushes(context).noted()

  /** Creates Dirac's notification channels; cheap once they exist. */
  @JvmStatic
  fun ensureChannels(context: Context) {
    appContext = context.applicationContext
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val notification = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    val messageSound = sound(context, R.raw.dirac_message)
    val inviteSound = sound(context, R.raw.dirac_invite)
    fun channel(id: String, name: String, importance: Int, description: String, sound: Uri?, attributes: AudioAttributes?) =
      NotificationChannel(id, name, importance).apply {
        this.description = description
        setSound(sound, attributes)
        enableVibration(sound != null)
        setShowBadge(id != CHANNEL_BACKGROUND && id != CHANNEL_CALLS)
      }
    val ringing = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    manager.createNotificationChannels(listOf(
      channel(CHANNEL_DIRECT, "Direct messages", NotificationManager.IMPORTANCE_HIGH,
        "Messages in 1-to-1 chats", messageSound, notification),
      channel(CHANNEL_MENTIONS, "Mentions and keywords", NotificationManager.IMPORTANCE_HIGH,
        "Messages that mention you or match one of your keywords", messageSound, notification),
      channel(CHANNEL_ROOMS, "Rooms", NotificationManager.IMPORTANCE_DEFAULT,
        "Messages in rooms you set to notify", messageSound, notification),
      channel(CHANNEL_SILENT, "Silent messages", NotificationManager.IMPORTANCE_LOW,
        "Messages delivered without sound", null, null),
      channel(CHANNEL_INVITATIONS, "Invitations", NotificationManager.IMPORTANCE_DEFAULT,
        "Invitations to rooms and chats", inviteSound, notification),
      channel(CHANNEL_SIGN_INS, "New sign-ins", NotificationManager.IMPORTANCE_HIGH,
        "Requests to verify new sign-ins to your account", inviteSound, notification),
      channel(CHANNEL_CALLS, "Calls", NotificationManager.IMPORTANCE_HIGH,
        "Incoming calls", RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), ringing),
      channel(CHANNEL_BACKGROUND, "Receiving messages", NotificationManager.IMPORTANCE_MIN,
        "Shown briefly while Dirac fetches a new message", null, null),
    ))
  }

  private fun sound(context: Context, raw: Int): Uri =
    Uri.parse("${ContentResolver.SCHEME_ANDROID_RESOURCE}://${context.packageName}/$raw")

  /**
   * Shows or replaces one notification, as the backend's notifier asks, and
   * returns once Android lists it: [POSTED]. [NOT_POSTED] when Android did
   * not take it, [TURNED_OFF] when the user turned Dirac's notifications, or
   * the kind's channel, off. Blocks for up to a few seconds: never call it on
   * the main thread.
   */
  @JvmStatic
  fun post(context: Context, json: String): Int {
    if (!allowed(context)) return TURNED_OFF
    ensureChannels(context)
    val request = JSONObject(json)
    if (channelOff(context, request.optString("channel"))) return TURNED_OFF
    val posted = synchronized(lock) {
      when (request.optString("kind")) {
        "message" -> postMessage(context, request)
        "invites" -> postInvites(context, request)
        "signIn" -> postSignIn(context, request)
        "call" -> postCall(context, request)
        "test" -> postTest(context, request)
        else -> false
      }
    }
    return if (posted) POSTED else NOT_POSTED
  }

  private fun channelOff(context: Context, channel: String): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || channel.isEmpty()) return false
    val manager = context.getSystemService(NotificationManager::class.java) ?: return false
    return manager.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE
  }

  /**
   * Removes notifications: those of the rooms `roomIds` of `account`, its
   * invitations (`invites`), its verification request (`signIn`), the ring
   * of one `call`, all but its request and rings (`read`), every one of `account`, or every one of Dirac's without an
   * account. With `keep`, the account's room notifications for
   * rooms not in it that were posted before `before` (an earlier run's).
   * Returns once Android no longer lists them: whether it does not.
   */
  @JvmStatic
  fun cancel(context: Context, json: String): Boolean {
    val request = JSONObject(json)
    return synchronized(lock) {
      val account = request.optString("account").takeIf { request.has("account") }
      // One event's message, which is not to be told after all.
      val eventId = request.optString("eventId").takeIf { request.has("eventId") }
      val roomId = request.optString("roomId").takeIf { request.has("roomId") }
      if (account != null && eventId != null && roomId != null) {
        when (withoutEvent(context, account, roomId, eventId)) {
          true -> return@synchronized true
          null -> return@synchronized false
          false -> {}
        }
      }
      val rooms = request.optJSONArray("roomIds")?.let { strings(it) }
        ?: if (eventId != null && roomId != null) setOf(roomId) else null
      val keep = request.optJSONArray("keep")?.let { strings(it) }
      val except = request.optJSONArray("except")?.let { strings(it) }
      val before = request.optLong("before", 0)
      val call = request.optString("call").takeIf { request.has("call") }
      // Accounts no longer signed in: the launcher lists no chat of theirs.
      except?.let { forgetConversations(context) { id -> it.none { of -> id.startsWith(roomTag(of, "")) } } }
      val gone = mutableListOf<Pair<String, Int>>()
      val now = standing(context) ?: return@synchronized false
      for (shown in now) {
        val extras = shown.notification.extras
        val ofAccount = extras.getString(EXTRA_ACCOUNT)
        if (shown.id == ID_TEST || shown.id == ID_SUMMARY || ofAccount == null) continue
        if (account != null && ofAccount != account) continue
        val room = extras.getString(EXTRA_ROOM_ID)
        val goes = when {
          // Accounts no longer signed in: everything of theirs goes.
          except != null -> ofAccount !in except
          account == null -> true
          rooms != null -> shown.id == ID_ROOM && room in rooms
          // What an earlier run left: posted before this one began.
          keep != null -> shown.id == ID_ROOM && room !in keep && shown.postTime < before
          request.optBoolean("invites") -> shown.id == ID_INVITES
          call != null -> shown.id == ID_CALL && account != null && shown.tag == callTag(account, call)
          // Read elsewhere: a verification request and a call are nothing to read.
          request.optBoolean("read") -> shown.id !in APART
          request.optBoolean("signIn") -> shown.id == ID_SIGN_IN
          else -> true
        }
        if (goes) gone.add(shown.tag to shown.id)
      }
      val withdrawn = gate(context).withdraw(gone)
      // A group goes with its last member.
      val after = standing(context) ?: return@synchronized false
      val summaries = after.filter { shown ->
        val of = shown.notification.extras.getString(EXTRA_ACCOUNT)
        shown.id == ID_SUMMARY && of != null && (account == null || of == account) &&
          after.none { it.id !in APART && it.notification.extras.getString(EXTRA_ACCOUNT) == of }
      }
      gate(context).withdraw(summaries.map { it.tag to it.id }) && withdrawn
    }
  }

  /**
   * Takes one event's message out of its room's notification, silently.
   * True when that is done or there was nothing to take out; false when no
   * message would be left, and the caller removes the notification; null
   * when Android did not take the update.
   */
  private fun withoutEvent(context: Context, account: String, room: String, event: String): Boolean? {
    val tag = roomTag(account, room)
    val now = standing(context) ?: return null
    val shown = now.firstOrNull { it.tag == tag && it.id == ID_ROOM } ?: return true
    val style = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(shown.notification)
      ?: return false
    val left = style.messages.filter { it.extras.getString(EXTRA_EVENT_ID) != event }
    if (left.size == style.messages.size) return true
    if (left.isEmpty()) return false
    style.messages.clear()
    style.messages.addAll(left)
    val last = left.last()
    val updated = NotificationCompat.Builder(context, shown.notification)
      .setStyle(style)
      .setContentText(last.text)
      // A tap opens the newest message left, not the one taken out.
      .setContentIntent(tap(context, tag, "room", account, room, last.extras.getString(EXTRA_EVENT_ID)))
      .setSilent(true)
      .build()
    return if (send(context, tag, ID_ROOM, updated)) true else null
  }

  /**
   * Puts "New message" in place of what every room's notification says, as
   * the user turned off showing message content: no message said before
   * stays to be read in the shade. Returns once Android lists the changes.
   */
  @JvmStatic
  fun hideText(context: Context): Boolean = synchronized(lock) {
    var done = true
    for (shown in standing(context) ?: return@synchronized false) {
      if (shown.id != ID_ROOM) continue
      val style = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(shown.notification) ?: continue
      if (style.messages.all { it.text?.toString() == HIDDEN }) continue
      withoutText(style)
      val updated = NotificationCompat.Builder(context, shown.notification)
        .setStyle(style)
        .setContentText(HIDDEN)
        .setSilent(true)
        .build()
      if (!send(context, shown.tag, shown.id, updated)) done = false
    }
    done
  }

  /** What a message says when its content is not shown. */
  private const val HIDDEN = "New message"

  private fun withoutText(style: NotificationCompat.MessagingStyle) {
    val hidden = style.messages.map { before ->
      NotificationCompat.MessagingStyle.Message(HIDDEN, before.timestamp, before.person).also {
        it.extras.putAll(before.extras)
      }
    }
    style.messages.clear()
    style.messages.addAll(hidden)
  }

  /**
   * Changes only the artwork of a message still in the shade: [POSTED] once
   * Android lists the change, [NOT_POSTED] when it has to be tried again (a
   * newer post took the notification's place meanwhile, or Android did not
   * answer), [TURNED_OFF] when there is nothing to change.
   */
  @JvmStatic
  fun updateArtwork(context: Context, json: String): Int {
    val request = JSONObject(json)
    val sender = NotificationArtwork.picture(request.optString("senderIcon"))
    val conversation = NotificationArtwork.picture(request.optString("conversationIcon"))
    if (sender == null && conversation == null) return TURNED_OFF
    return synchronized(lock) {
      val tag = roomTag(request.getString("account"), request.getString("roomId"))
      val shown = (standing(context) ?: return NOT_POSTED).firstOrNull { it.tag == tag && it.id == ID_ROOM }
        ?: return TURNED_OFF
      val style = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(shown.notification)
        ?: return TURNED_OFF
      val event = request.getString("eventId")
      val index = style.messages.indexOfFirst { it.extras.getString(EXTRA_EVENT_ID) == event }
      if (index < 0) return TURNED_OFF
      val before = style.messages[index]
      if (sender != null) before.person?.let { pictured(style, it, sender, mark(request)) }
      // Older messages can change their own person icon. The conversation's
      // icon belongs to the newest one.
      val icon = if (style.isGroupConversation) conversation else sender
      val update = NotificationCompat.Builder(context, shown.notification)
        .setStyle(style)
        .setOnlyAlertOnce(true)
        .setSilent(true)
        .setLargeIcon(shown.notification.getLargeIcon())
      if (index == style.messages.lastIndex && icon != null) {
        update.setLargeIcon(icon.toIcon(context))
        val extras = shown.notification.extras
        val account = extras.getString(EXTRA_ACCOUNT)
        val room = extras.getString(EXTRA_ROOM_ID)
        val name = extras.getString(EXTRA_PUBLIC_NAME)
        if (account != null && room != null && name != null) {
          update.setShortcutId(
            conversation(context, account, room, name, icon, style.messages[index].person.takeIf { !style.isGroupConversation })
          )
        }
      } else if (sender == null) return TURNED_OFF
      val version = shown.notification.extras.getLong(EXTRA_VERSION)
      if (gate(context).post(tag, ID_ROOM, update.build(), version)) POSTED else NOT_POSTED
    }
  }

  /**
   * Gives every message of `person` in `style` the picture `icon`. Android
   * draws one picture for what one person said in a row, the oldest
   * message's: a tile that stood in for the picture then would stay.
   *
   * A shade that drew a message before keeps it, picture included, while its
   * name, text and time are the same. One whose picture changes is given
   * another time, a millisecond later, and is drawn again.
   */
  private fun pictured(style: NotificationCompat.MessagingStyle, person: Person, icon: IconCompat, mark: String) {
    val updated = style.messages.map { before ->
      val by = before.person?.takeIf { it.key == person.key } ?: return@map before
      if (before.extras.getString(EXTRA_PICTURE) == mark) return@map before
      NotificationCompat.MessagingStyle.Message(before.text, before.timestamp + 1, by.toBuilder().setIcon(icon).build()).also {
        it.extras.putAll(before.extras)
        it.extras.putString(EXTRA_PICTURE, mark)
      }
    }
    style.messages.clear()
    style.messages.addAll(updated)
  }

  /** Gives every message in `style` that has a picture the initial of who said it, drawn anew as in [pictured]. */
  private fun withoutPictures(context: Context, account: String, style: NotificationCompat.MessagingStyle) {
    val plain = style.messages.map { before ->
      val by = before.person?.takeIf { before.extras.getString(EXTRA_PICTURE) != null } ?: return@map before
      val icon = NotificationArtwork.initial(context, account, by.name?.toString().orEmpty())
      NotificationCompat.MessagingStyle.Message(before.text, before.timestamp + 1, by.toBuilder().setIcon(icon).build()).also {
        it.extras.putAll(before.extras)
        it.extras.remove(EXTRA_PICTURE)
      }
    }
    style.messages.clear()
    style.messages.addAll(plain)
  }

  /** Tells the sender's picture in `request` from another. */
  private fun mark(request: JSONObject) = request.optString("senderIcon").hashCode().toString()

  /**
   * The shortcut that makes the room's notification a conversation to
   * Android, which then draws `icon` beside it, and the sender's picture
   * beside each message. The launcher lists the latest few too; one opens
   * its room. Null where Android knows no conversations or takes none now:
   * the notification shows without its pictures then.
   */
  private fun conversation(context: Context, account: String, room: String, name: String, icon: IconCompat, person: Person?): String? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val id = roomTag(account, room)
    val shortcut = ShortcutInfoCompat.Builder(context, id)
      // Android refuses a shortcut without a name.
      .setShortLabel(name.ifBlank { room })
      .setLongLived(true)
      .setIcon(icon)
      .setIntent(open(context, id, "room", account, room, null))
      .apply { person?.let { setPerson(it) } }
      .build()
    return try {
      if (ShortcutManagerCompat.pushDynamicShortcut(context, shortcut)) id else null
    } catch (error: RuntimeException) {
      // Before the first unlock after a start, for one.
      null
    }
  }

  /**
   * Takes away conversations of `account`, which the launcher lists beside
   * the app's icon: those of the rooms `roomIds`, those of every room not
   * among `joined`, or all. Whether Android took it.
   */
  @JvmStatic
  fun forget(context: Context, json: String): Boolean {
    val request = JSONObject(json)
    val account = request.getString("account")
    val of = roomTag(account, "")
    val rooms = request.optJSONArray("roomIds")?.let { strings(it) }
    val joined = request.optJSONArray("joined")?.let { strings(it) }
    return synchronized(lock) {
      forgetConversations(context) { id ->
        val room = id.removePrefix(of)
        id.startsWith(of) && (rooms == null || room in rooms) && (joined == null || room !in joined)
      }
    }
  }

  /** Takes away the conversations whose shortcut `goes`. Whether Android took it. */
  private fun forgetConversations(context: Context, goes: (String) -> Boolean): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return true
    return try {
      val gone = ShortcutManagerCompat
        .getShortcuts(context, ShortcutManagerCompat.FLAG_MATCH_DYNAMIC or ShortcutManagerCompat.FLAG_MATCH_CACHED)
        .map { it.id }
        .filter { it.startsWith("room|") && goes(it) }
      if (gone.isNotEmpty()) ShortcutManagerCompat.removeLongLivedShortcuts(context, gone)
      true
    } catch (error: RuntimeException) {
      // Not answered before the first unlock, for one.
      false
    }
  }

  /** The account's grouped notifications besides the group's summary. */
  private fun members(context: Context, account: String) =
    standing(context).orEmpty().filter {
      it.id !in APART &&
        it.notification.extras.getString(EXTRA_ACCOUNT) == account
    }

  /**
   * The notification a short foreground service shows while Dirac fetches a
   * pushed message (`startForeground(ID_SERVICE, ...)`): silent, minimal, and
   * free of anything private, so the lock screen may show it whole. The
   * service starts only once a push's work has taken some seconds.
   */
  @JvmStatic
  fun serviceNotification(context: Context): android.app.Notification {
    ensureChannels(context)
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val open = PendingIntent.getActivity(context, ID_SERVICE, launch ?: Intent(), PendingIntent.FLAG_IMMUTABLE)
    return NotificationCompat.Builder(context, CHANNEL_BACKGROUND)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle("Checking for new messages")
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setSilent(true)
      .setOngoing(true)
      .setShowWhen(false)
      .setContentIntent(open)
      .build()
  }

  /**
   * The notification of the call the user is in (`startForeground(ID_CALL,
   * ...)`, `tauri-plugin-call`), in Android's own style for a call: the room
   * or person `name`, how long since `since` (null until it connected),
   * whether a phone call holds it (`held`), `hangUp`, and `microphone`, which
   * turns the microphone on or off. A tap returns to the call. It makes no
   * sound: the channel's is for a call that comes in. A lock screen that hides
   * what is private names the app only.
   */
  @JvmStatic
  fun callNotification(
    context: Context,
    account: String,
    room: String,
    name: String,
    muted: Boolean,
    since: Long?,
    held: Boolean,
    hangUp: PendingIntent,
    microphone: PendingIntent,
  ): Notification {
    ensureChannels(context)
    val open = tap(context, "call|$account|$room", "call", account, room, null)
    fun build(shown: String, public: Notification?) =
      NotificationCompat.Builder(context, CHANNEL_CALLS)
        .setSmallIcon(R.drawable.dirac_notification)
        .setStyle(
          NotificationCompat.CallStyle.forOngoingCall(
            Person.Builder()
              .setName(shown.ifBlank { room })
              .setIcon(public?.let { NotificationArtwork.initial(context, account, name) })
              .setImportant(true)
              .build(),
            hangUp,
          )
        )
        // Otherwise Android's own words for a call that goes on.
        .setContentText(if (held) HELD else null)
        // Before Android 12 the call style takes its text from here alone.
        .apply { if (held) addExtras(Bundle().apply { putCharSequence(NotificationCompat.EXTRA_TEXT, HELD) }) }
        .addAction(0, if (muted) "Unmute mic" else "Mute mic", microphone)
        .setCategory(NotificationCompat.CATEGORY_CALL)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setVisibility(if (public == null) NotificationCompat.VISIBILITY_PUBLIC else NotificationCompat.VISIBILITY_PRIVATE)
        .setPublicVersion(public)
        .setContentIntent(open)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setSilent(true)
        .setShowWhen(since != null)
        .apply { since?.let { setWhen(it).setUsesChronometer(true) } }
        .build()
    val app = context.applicationInfo.loadLabel(context.packageManager).toString()
    return build(name, build(app, null))
  }

  private var pendingTap: Intent? = null
  private var tapListener: (() -> Unit)? = null

  /**
   * Keeps a tap on one of Dirac's notifications for the page, which takes it
   * when it is ready (`take_tap`). Any activity of the app may hand over the
   * intent it was started or resumed with: one that was not a tap, or a task
   * opened again from Recents, is not kept. Whether it was a tap.
   */
  @JvmStatic
  @JvmOverloads
  fun offerTap(intent: Intent?, launch: Boolean = false): Boolean {
    if (intent?.action != ACTION_OPEN || intent.getStringExtra(EXTRA_ACCOUNT) == null) return false
    if (launch && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false
    // An activity recreated from its task's first intent: a tap taken before.
    val id = intent.getStringExtra(EXTRA_TAP_ID)
    if (launch && id != null && taps()?.taken(id) == true) return false
    val listener = synchronized(tapLock) {
      pendingTap = Intent(intent)
      tapListener
    }
    listener?.invoke()
    return true
  }

  /** The tap kept for the page, once. */
  @JvmStatic
  fun takeTap(): Intent? = synchronized(tapLock) {
    pendingTap.also { tap ->
      pendingTap = null
      tap?.getStringExtra(EXTRA_TAP_ID)?.let { id -> taps()?.take(id) }
    }
  }

  @JvmStatic
  fun hasTap(): Boolean = synchronized(tapLock) { pendingTap != null }

  /** Who is told when a tap is kept: the plugin, which tells the page. */
  @JvmStatic
  fun onTap(listener: (() -> Unit)?) {
    synchronized(tapLock) { tapListener = listener }
  }

  /**
   * Starts the app anew: this process ends, backend included, and the app's
   * `Restart` (scripts/prepare-android-backend.mjs), in a process of its own,
   * starts the launch activity in a new task once this one is gone. For a
   * window whose way to the backend stopped answering (the webview's looper
   * let go of it, which only a new process mends); the user asked for it.
   */
  @JvmStatic
  fun restartApp(context: Context) {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
    val component = launch.component ?: return
    context.startActivity(
      Intent()
        .setClassName(context, "chat.dirac.backend.Restart")
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
        .putExtra("chat.dirac.restart.NEXT", Intent.makeRestartActivityTask(component))
        .putExtra("chat.dirac.restart.PID", Process.myPid())
    )
    Runtime.getRuntime().exit(0)
  }

  /** Whether one of the app's activities is on screen now. */
  @JvmStatic
  fun foreground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }

  /** `{"granted", "enabled", "blocked"}`, for Settings. */
  @JvmStatic
  fun state(context: Context): String {
    ensureChannels(context)
    val manager = NotificationManagerCompat.from(context)
    val blocked = JSONArray()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      for (channel in manager.notificationChannels) {
        if (channel.importance == NotificationManager.IMPORTANCE_NONE) blocked.put(channel.id)
      }
    }
    return JSONObject()
      .put("granted", granted(context))
      .put("enabled", manager.areNotificationsEnabled())
      .put("blocked", blocked)
      .toString()
  }

  /** Whether the user lets the app post notifications (Android 13 asks). */
  @JvmStatic
  fun granted(context: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

  private fun allowed(context: Context): Boolean =
    granted(context) && NotificationManagerCompat.from(context).areNotificationsEnabled()

  private fun listedNow(context: Context): List<StatusBarNotification> {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return emptyList()
    return manager.activeNotifications.filter { it.packageName == context.packageName }
  }

  /** Posts `notification` once its turn comes; whether Android lists it. */
  private fun send(context: Context, tag: String, id: Int, notification: Notification): Boolean =
    gate(context).post(tag, id, notification)

  /**
   * Dirac's notifications as Android lists them; null when Android did not
   * say, which is never taken for "none".
   */
  private fun standing(context: Context): List<Posted>? {
    val listed = try {
      listedNow(context)
    } catch (error: RuntimeException) {
      return null
    }
    return listed.map { Posted(it.tag ?: "", it.id, it.notification, it.postTime) }
  }

  private fun strings(array: JSONArray): Set<String> = (0 until array.length()).map { array.getString(it) }.toSet()

  private fun roomTag(account: String, room: String) = "room|$account|$room"
  private fun invitesTag(account: String) = "invites|$account"
  private fun signInTag(account: String) = "sign-in|$account"
  private fun callTag(account: String, call: String) = "call|$account|$call"
  private fun summaryTag(account: String) = "summary|$account"
  private fun group(account: String) = "dirac|$account"

  private fun extras(account: String, room: String?, event: String?, name: String? = null) = Bundle().apply {
    putString(EXTRA_ACCOUNT, account)
    name?.let { putString(EXTRA_PUBLIC_NAME, it) }
    room?.let { putString(EXTRA_ROOM_ID, it) }
    event?.let { putString(EXTRA_EVENT_ID, it) }
  }

  /** What a tap sends the activity: open `account` at `room` and `event`. */
  private fun tap(context: Context, tag: String, opens: String, account: String, room: String?, event: String?): PendingIntent {
    val intent = open(context, tag, opens, account, room, event)
      .putExtra(EXTRA_TAP_ID, java.util.UUID.randomUUID().toString())
    // The request code tells one notification's intent from another's, whose
    // extras would otherwise take its place.
    return PendingIntent.getActivity(
      context,
      tag.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun open(context: Context, tag: String, opens: String, account: String, room: String?, event: String?): Intent {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
    return Intent(ACTION_OPEN).apply {
      component = launch?.component
      setPackage(context.packageName)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      // Tells one notification's intent from every other's (the request
      // code alone can be the same for two tags).
      data = Uri.Builder().scheme("dirac-notification").opaquePart(tag).build()
      putExtra(EXTRA_OPENS, opens)
      putExtra(EXTRA_ACCOUNT, account)
      room?.let { putExtra(EXTRA_ROOM_ID, it) }
      event?.let { putExtra(EXTRA_EVENT_ID, it) }
    }
  }

  private fun postMessage(context: Context, request: JSONObject): Boolean {
    val account = request.getString("account")
    val accountName = request.optString("accountName", account)
    val room = request.getString("roomId")
    val event = request.getString("eventId")
    val roomName = request.optString("roomName").takeIf { it.isNotBlank() }
    val direct = request.optBoolean("direct")
    val senderName = request.optString("senderName").ifBlank { request.optString("sender") }
    val text = request.optString("text").ifBlank { HIDDEN }
    // Whether messages show what they say: when not, neither does any
    // message shown before.
    val content = request.optBoolean("content", false)
    val channel = request.optString("channel", CHANNEL_ROOMS)
    val unread = request.optInt("unread", 1).coerceAtLeast(1)
    // Which account, when more than one is signed in.
    val label = request.optString("accountLabel").takeIf { request.has("accountLabel") && it.isNotBlank() && it != "null" }
    val replaces = request.optBoolean("replaces")
    val time = System.currentTimeMillis()
    val tag = roomTag(account, room)
    val title = roomName ?: senderName

    val me = Person.Builder().setName("You").setKey(account).build()
    // The messages already shown for the room stay, newest last.
    // Unknown what the room's notification holds: built on nothing, it would
    // drop the messages it shows.
    val previous = (standing(context) ?: return false).firstOrNull { it.tag == tag && it.id == ID_ROOM }
    val style = previous?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it.notification) }
      ?: NotificationCompat.MessagingStyle(me)
    val senderPicture = NotificationArtwork.picture(request.optString("senderIcon"))
    // Where the user wants no pictures, those of messages shown before go too.
    val pictures = request.optBoolean("pictures", true)
    if (!pictures) withoutPictures(context, account, style)
    // Until the picture comes, what the sender's messages show already.
    val earlier = style.messages.lastOrNull { it.person?.key == request.optString("sender") }
    val senderIcon = senderPicture
      ?: earlier?.person?.icon
      ?: NotificationArtwork.initial(context, account, senderName)
    val conversationIcon = if (direct) senderIcon else
      NotificationArtwork.picture(request.optString("conversationIcon"))
        ?: NotificationArtwork.initial(context, account, title)
    val sender = Person.Builder().setName(senderName).setKey(request.optString("sender")).setIcon(senderIcon).build()
    if (senderPicture != null) pictured(style, sender, senderPicture, mark(request))
    if (!content) withoutText(style)
    style.conversationTitle = if (direct) null else title
    style.isGroupConversation = !direct
    val message = NotificationCompat.MessagingStyle.Message(text, time, sender)
    message.extras.putString(EXTRA_EVENT_ID, event)
    message.extras.putString(
      EXTRA_PICTURE,
      if (senderPicture != null) mark(request) else earlier?.extras?.getString(EXTRA_PICTURE),
    )
    // What an event says, in place of the "Encrypted message" shown for it,
    // only while that is still shown: one read or dismissed stays away.
    val replaced = if (replaces) style.messages.indexOfFirst { it.extras.getString(EXTRA_EVENT_ID) == event } else -1
    if (replaces && (previous == null || replaced < 0)) return true
    // Told again (a push handed over again before it was recorded): it shows
    // already, and is neither added nor sounded a second time.
    if (!replaces && style.messages.any { it.extras.getString(EXTRA_EVENT_ID) == event }) return true
    if (replaced >= 0) {
      val before = style.messages[replaced]
      val again = NotificationCompat.MessagingStyle.Message(text, before.timestamp, sender)
      again.extras.putAll(message.extras)
      style.messages[replaced] = again
    } else {
      style.addMessage(message)
    }
    while (style.messages.size > KEEP_MESSAGES) style.messages.removeAt(0)

    val count = if (unread > 1) "$unread new messages" else "New message"
    val public = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(title)
      .setContentText(count)
      .setNumber(unread)
      .setGroup(group(account))
      .setContentIntent(tap(context, tag, "room", account, room, event))
      .build()
    // An older message told anew leaves the newest one's pictures.
    val older = replaced >= 0 && replaced != style.messages.lastIndex
    val notification = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setStyle(style)
      .setShortcutId(
        if (older) previous?.notification?.shortcutId
        else conversation(context, account, room, title, conversationIcon, sender.takeIf { direct }),
      )
      .setLargeIcon(
        if (older && pictures) previous?.notification?.getLargeIcon() else conversationIcon.toIcon(context),
      )
      .setContentTitle(title)
      .setContentText(text)
      .setNumber(unread)
      .setWhen(time)
      .setShowWhen(true)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setSubText(label)
      .setPriority(priority(channel))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .setGroup(group(account))
      .setContentIntent(tap(context, tag, "room", account, room, event))
      .setAutoCancel(true)
      // A replacement changes what is shown; it is not news.
      .setSilent(replaces)
      .addExtras(extras(account, room, event, title))
      .build()
    if (!send(context, tag, ID_ROOM, notification)) return false
    // The room's notification shows without its group's summary too.
    postSummary(context, account, accountName, channel, tag, title)
    return true
  }

  private fun postInvites(context: Context, request: JSONObject): Boolean {
    val account = request.getString("account")
    val accountName = request.optString("accountName", account)
    val rooms = request.optJSONArray("rooms")?.let { array -> (0 until array.length()).map { array.getString(it) } }.orEmpty()
    val channel = request.optString("channel", CHANNEL_INVITATIONS)
    val label = request.optString("accountLabel").takeIf { request.has("accountLabel") && it.isNotBlank() && it != "null" }
    val tag = invitesTag(account)
    val text = when (rooms.size) {
      0 -> "You have a new invitation"
      1 -> rooms[0]
      else -> "${rooms.size} new invitations"
    }
    val public = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle("Invitation")
      .setGroup(group(account))
      .build()
    val inbox = NotificationCompat.InboxStyle()
    rooms.take(KEEP_MESSAGES).forEach { inbox.addLine(it) }
    val notification = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(if (rooms.size > 1) "Invitations" else "Invitation")
      .setContentText(text)
      .setStyle(if (rooms.size > 1) inbox else null)
      .setNumber(rooms.size.coerceAtLeast(1))
      .setCategory(NotificationCompat.CATEGORY_SOCIAL)
      .setSubText(label)
      .setPriority(priority(channel))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .setGroup(group(account))
      .setContentIntent(tap(context, tag, "invites", account, null, null))
      .setAutoCancel(true)
      .addExtras(extras(account, null, null, "Invitations"))
      .build()
    if (!send(context, tag, ID_INVITES, notification)) return false
    postSummary(context, account, accountName, channel, tag, "Invitations")
    return true
  }

  /**
   * A device of the account asks this one to verify with it. It goes by
   * itself when the request can no longer be answered, also if the app does
   * not run then.
   */
  private fun postSignIn(context: Context, request: JSONObject): Boolean {
    val account = request.getString("account")
    val channel = request.optString("channel", CHANNEL_SIGN_INS)
    val left = request.optLong("expiresAt", 0).let { if (it > 0) it - System.currentTimeMillis() else 0 }
    if (request.has("expiresAt") && left <= 0) return true
    val label = request.optString("accountLabel").takeIf { request.has("accountLabel") && it.isNotBlank() && it != "null" }
    val tag = signInTag(account)
    val title = request.getString("title")
    val text = request.getString("text")
    val open = tap(context, tag, "verification", account, null, null)
    val public = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle("Verification request")
      .setContentIntent(open)
      .build()
    val builder = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setSubText(label)
      .setPriority(priority(channel))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .setContentIntent(open)
      .setAutoCancel(true)
      .addExtras(extras(account, null, null, title))
    if (left > 0) builder.setTimeoutAfter(left)
    return send(context, tag, ID_SIGN_IN, builder.build())
  }

  /**
   * A call that rings the account while the app is not on screen: it sounds
   * until it is answered, declined, looked at or over. A tap opens the
   * account and room, where the app shows the ring with its buttons.
   */
  private fun postCall(context: Context, request: JSONObject): Boolean {
    val account = request.getString("account")
    val channel = request.optString("channel", CHANNEL_CALLS)
    val left = request.getLong("expiresAt") - System.currentTimeMillis()
    if (left <= 0) return true
    val label = request.optString("accountLabel").takeIf { request.has("accountLabel") && it.isNotBlank() && it != "null" }
    val tag = callTag(account, request.getString("call"))
    val room = request.getString("roomId")
    val title = request.getString("title")
    val text = request.getString("text")
    val open = tap(context, tag, "room", account, room, null)
    val public = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(text)
      .setContentIntent(open)
      .build()
    val notification = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(title)
      .setContentText(text)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setSubText(label)
      .setPriority(priority(channel))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .setContentIntent(open)
      .setAutoCancel(true)
      .setTimeoutAfter(left)
      .addExtras(extras(account, room, null, title))
      .build()
    if (channel == CHANNEL_CALLS) notification.flags = notification.flags or Notification.FLAG_INSISTENT
    return send(context, tag, ID_CALL, notification)
  }

  /** The account's group: its name, and its rooms in the collapsed view. */
  private fun postSummary(context: Context, account: String, accountName: String, channel: String, posted: String, title: CharSequence) {
    // The notification just posted may not be listed yet.
    val lines = listOf(title) + members(context, account)
      .filter { it.tag != posted }
      // The room's own name: the title Android shows for a conversation
      // also names the sender.
      .mapNotNull { it.notification.extras.getString(EXTRA_PUBLIC_NAME) }
    val inbox = NotificationCompat.InboxStyle().setSummaryText(accountName)
    lines.take(KEEP_MESSAGES).forEach { inbox.addLine(it) }
    val tag = summaryTag(account)
    // On a lock screen that hides what is private, the group names its rooms
    // only: no account, no sender, no text.
    val rooms = lines.distinct()
    val public = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(rooms.take(3).joinToString(", ") + if (rooms.size > 3) ", +${rooms.size - 3}" else "")
      .setContentText(if (rooms.size > 1) "${rooms.size} conversations" else "New message")
      .setGroup(group(account))
      .setGroupSummary(true)
      .build()
    val summary = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle(accountName)
      .setSubText(accountName)
      .setStyle(inbox)
      .setGroup(group(account))
      .setGroupSummary(true)
      .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .setContentIntent(tap(context, tag, "account", account, null, null))
      .setAutoCancel(true)
      .addExtras(extras(account, null, null))
      .build()
    send(context, tag, ID_SUMMARY, summary)
  }

  private fun postTest(context: Context, request: JSONObject): Boolean {
    val channel = request.optString("channel", CHANNEL_DIRECT)
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val open = PendingIntent.getActivity(context, ID_TEST, launch ?: Intent(), PendingIntent.FLAG_IMMUTABLE)
    val notification = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setContentTitle("Dirac")
      .setContentText("Test notification received.")
      .setPriority(priority(channel))
      .setContentIntent(open)
      .setAutoCancel(true)
      .build()
    return send(context, "test", ID_TEST, notification)
  }

  // Android before 8 takes the priority from each notification, not its channel.
  private fun priority(channel: String) = when (channel) {
    CHANNEL_DIRECT, CHANNEL_MENTIONS, CHANNEL_SIGN_INS, CHANNEL_CALLS -> NotificationCompat.PRIORITY_HIGH
    CHANNEL_SILENT -> NotificationCompat.PRIORITY_LOW
    CHANNEL_BACKGROUND -> NotificationCompat.PRIORITY_MIN
    else -> NotificationCompat.PRIORITY_DEFAULT
  }
}
