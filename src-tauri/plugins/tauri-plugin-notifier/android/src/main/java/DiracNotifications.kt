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
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.annotation.SuppressLint
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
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
  const val CHANNEL_CALLS = "calls"
  const val CHANNEL_BACKGROUND = "background"

  /** The action of the intent a tap on a notification sends to the activity. */
  const val ACTION_OPEN = "chat.dirac.action.OPEN_NOTIFICATION"
  const val EXTRA_ACCOUNT = "chat.dirac.extra.ACCOUNT"
  const val EXTRA_ROOM_ID = "chat.dirac.extra.ROOM_ID"
  const val EXTRA_EVENT_ID = "chat.dirac.extra.EVENT_ID"
  /** `room`, `invites` or `account`. */
  const val EXTRA_OPENS = "chat.dirac.extra.OPENS"
  /** What a notification names on a lock screen that hides the rest. */
  private const val EXTRA_PUBLIC_NAME = "chat.dirac.extra.PUBLIC_NAME"

  // Notifications are told apart by tag; the ID says the kind.
  private const val ID_ROOM = 1
  private const val ID_INVITES = 2
  private const val ID_SUMMARY = 3
  private const val ID_TEST = 4

  /** The ID of the notification a foreground service shows while it fetches pushed messages. */
  const val ID_SERVICE = 5

  /** How many messages a room's notification keeps. */
  private const val KEEP_MESSAGES = 6

  private val lock = Any()

  /** A notification as Dirac last left it: listed by Android, or about to be. */
  private class Posted(val tag: String, val id: Int, val notification: Notification, val postTime: Long)

  // Android drops the updates of an app that posts more than five a second
  // ("Shedding"), and lists a post only a moment after it is made. Every post
  // goes out through this outbox, one each SEND_GAP_MS at most; a newer
  // version of a notification still waiting there takes the older one's
  // place, and the next post builds on the newest version.
  private const val SEND_GAP_MS = 300L
  /** How long a post that went out is preferred to Android's list. */
  private const val SETTLE_MS = 2_000L
  private val outbox = LinkedHashMap<String, Posted>()
  private val sent = HashMap<String, Posted>()
  private var lastSend = 0L
  private var flushing = false
  private var appContext: Context? = null
  private val handler by lazy { Handler(Looper.getMainLooper()) }

  /** Creates Dirac's notification channels; cheap once they exist. */
  @JvmStatic
  fun ensureChannels(context: Context) {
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
        "Messages your settings deliver without a sound", null, null),
      channel(CHANNEL_INVITATIONS, "Invitations", NotificationManager.IMPORTANCE_DEFAULT,
        "Invitations to rooms and chats", inviteSound, notification),
      channel(CHANNEL_CALLS, "Calls", NotificationManager.IMPORTANCE_HIGH,
        "Incoming calls", RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), ringing),
      channel(CHANNEL_BACKGROUND, "Receiving messages", NotificationManager.IMPORTANCE_MIN,
        "Shown briefly while Dirac fetches a new message", null, null),
    ))
  }

  private fun sound(context: Context, raw: Int): Uri =
    Uri.parse("${ContentResolver.SCHEME_ANDROID_RESOURCE}://${context.packageName}/$raw")

  /** Shows or replaces one notification, as the backend's notifier asks. */
  @JvmStatic
  fun post(context: Context, json: String): Boolean {
    if (!allowed(context)) return false
    ensureChannels(context)
    val request = JSONObject(json)
    return synchronized(lock) {
      when (request.optString("kind")) {
        "message" -> postMessage(context, request)
        "invites" -> postInvites(context, request)
        "test" -> postTest(context, request)
        else -> false
      }
    }
  }

  /**
   * Removes notifications: those of the rooms `roomIds` of `account`, its
   * invitations (`invites`), every one of `account`, or every one of Dirac's
   * without an account. With `keep`, the account's room notifications for
   * rooms not in it that were posted before `before` (an earlier run's).
   */
  @JvmStatic
  fun cancel(context: Context, json: String) {
    val request = JSONObject(json)
    synchronized(lock) {
      val account = request.optString("account").takeIf { request.has("account") }
      // One event's message, which is not to be told after all.
      val eventId = request.optString("eventId").takeIf { request.has("eventId") }
      val roomId = request.optString("roomId").takeIf { request.has("roomId") }
      if (account != null && eventId != null && roomId != null) {
        if (withoutEvent(context, account, roomId, eventId)) return
      }
      val rooms = request.optJSONArray("roomIds")?.let { strings(it) }
        ?: if (eventId != null && roomId != null) setOf(roomId) else null
      val keep = request.optJSONArray("keep")?.let { strings(it) }
      val before = request.optLong("before", 0)
      // Android applies a cancel a moment later: what goes now is counted
      // out of the groups by hand.
      val gone = mutableSetOf<String>()
      for (shown in standing(context)) {
        val extras = shown.notification.extras
        val ofAccount = extras.getString(EXTRA_ACCOUNT)
        if (shown.id == ID_TEST || shown.id == ID_SUMMARY || ofAccount == null) continue
        if (account != null && ofAccount != account) continue
        val room = extras.getString(EXTRA_ROOM_ID)
        val goes = when {
          account == null -> true
          rooms != null -> shown.id == ID_ROOM && room in rooms
          // What an earlier run left: posted before this one began.
          keep != null -> shown.id == ID_ROOM && room !in keep && shown.postTime < before
          request.optBoolean("invites") -> shown.id == ID_INVITES
          else -> true
        }
        if (goes) {
          withdraw(context, shown.tag, shown.id)
          gone.add(shown.tag)
        }
      }
      for (shown in standing(context)) {
        if (shown.id != ID_SUMMARY) continue
        val of = shown.notification.extras.getString(EXTRA_ACCOUNT) ?: continue
        if (account != null && of != account) continue
        // A group goes with its last member.
        if (members(context, of, gone).isEmpty()) withdraw(context, shown.tag, shown.id)
      }
    }
  }

  /**
   * Takes one event's message out of its room's notification, silently.
   * Whether messages are left; with none, the caller removes the
   * notification.
   */
  private fun withoutEvent(context: Context, account: String, room: String, event: String): Boolean {
    val tag = roomTag(account, room)
    val shown = standing(context).firstOrNull { it.tag == tag && it.id == ID_ROOM } ?: return true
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
      .setSilent(true)
      .build()
    send(context, tag, ID_ROOM, updated)
    return true
  }

  /** The account's notifications besides its summary, less those in `gone`. */
  private fun members(context: Context, account: String, gone: Set<String> = emptySet()) =
    standing(context).filter {
      it.id != ID_SUMMARY && it.id != ID_TEST && it.tag !in gone &&
        it.notification.extras.getString(EXTRA_ACCOUNT) == account
    }

  /**
   * The notification a short foreground service shows while Dirac fetches a
   * pushed message (`startForeground(ID_SERVICE, ...)`): silent, minimal, and
   * free of anything private, so the lock screen may show it whole. Android
   * shows it only if the fetch takes longer than a few seconds.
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
    val listener = synchronized(lock) {
      pendingTap = Intent(intent)
      tapListener
    }
    listener?.invoke()
    return true
  }

  /** The tap kept for the page, once. */
  @JvmStatic
  fun takeTap(): Intent? = synchronized(lock) { pendingTap.also { pendingTap = null } }

  @JvmStatic
  fun hasTap(): Boolean = synchronized(lock) { pendingTap != null }

  /** Who is told when a tap is kept: the plugin, which tells the page. */
  @JvmStatic
  fun onTap(listener: (() -> Unit)?) {
    synchronized(lock) { tapListener = listener }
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

  private fun active(context: Context): List<StatusBarNotification> {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return emptyList()
    return try {
      manager.activeNotifications.filter { it.packageName == context.packageName }
    } catch (error: RuntimeException) {
      emptyList()
    }
  }

  private fun key(tag: String, id: Int) = "$id|$tag"

  /** Posts `notification` now, or once the gap since the last post has passed. */
  private fun send(context: Context, tag: String, id: Int, notification: Notification) {
    appContext = context.applicationContext
    val posted = Posted(tag, id, notification, System.currentTimeMillis())
    val now = SystemClock.elapsedRealtime()
    if (outbox.isEmpty() && now - lastSend >= SEND_GAP_MS) {
      deliver(context, posted, now)
      return
    }
    // A newer version keeps the older one's place in line.
    outbox[key(tag, id)] = posted
    if (!flushing) {
      flushing = true
      handler.postDelayed({ flush() }, (lastSend + SEND_GAP_MS - now).coerceAtLeast(0))
    }
  }

  private fun deliver(context: Context, posted: Posted, now: Long) {
    lastSend = now
    sent[key(posted.tag, posted.id)] = posted
    try {
      NotificationManagerCompat.from(context).notify(posted.tag, posted.id, posted.notification)
    } catch (error: RuntimeException) {
      sent.remove(key(posted.tag, posted.id))
    }
  }

  private fun flush() {
    synchronized(lock) {
      val context = appContext
      val next = outbox.entries.firstOrNull()
      if (context == null || next == null) {
        flushing = false
        return
      }
      outbox.remove(next.key)
      deliver(context, next.value, SystemClock.elapsedRealtime())
      if (outbox.isEmpty()) flushing = false else handler.postDelayed({ flush() }, SEND_GAP_MS)
    }
  }

  /** Removes a notification, also one still waiting to go out. */
  private fun withdraw(context: Context, tag: String, id: Int) {
    outbox.remove(key(tag, id))
    sent.remove(key(tag, id))
    NotificationManagerCompat.from(context).cancel(tag, id)
  }

  /**
   * Dirac's notifications as they stand: Android's list, with what went out
   * a moment ago or still waits to in place of what Android lists for them.
   */
  private fun standing(context: Context): List<Posted> {
    val now = System.currentTimeMillis()
    sent.values.removeAll { now - it.postTime > SETTLE_MS }
    val mine = LinkedHashMap(sent).apply { putAll(outbox) }
    val listed = active(context)
      .map { Posted(it.tag ?: "", it.id, it.notification, it.postTime) }
      .filter { key(it.tag, it.id) !in mine }
    return listed + mine.values
  }

  private fun strings(array: JSONArray): Set<String> = (0 until array.length()).map { array.getString(it) }.toSet()

  private fun roomTag(account: String, room: String) = "room|$account|$room"
  private fun invitesTag(account: String) = "invites|$account"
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
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val intent = Intent(ACTION_OPEN).apply {
      component = launch?.component
      setPackage(context.packageName)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      putExtra(EXTRA_OPENS, opens)
      putExtra(EXTRA_ACCOUNT, account)
      room?.let { putExtra(EXTRA_ROOM_ID, it) }
      event?.let { putExtra(EXTRA_EVENT_ID, it) }
    }
    // The request code tells one notification's intent from another's, whose
    // extras would otherwise take its place.
    return PendingIntent.getActivity(
      context,
      tag.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun postMessage(context: Context, request: JSONObject): Boolean {
    val account = request.getString("account")
    val accountName = request.optString("accountName", account)
    val room = request.getString("roomId")
    val event = request.getString("eventId")
    val roomName = request.optString("roomName").takeIf { it.isNotBlank() }
    val direct = request.optBoolean("direct")
    val senderName = request.optString("senderName").ifBlank { request.optString("sender") }
    val text = request.optString("text").ifBlank { "New message" }
    val channel = request.optString("channel", CHANNEL_ROOMS)
    val unread = request.optInt("unread", 1).coerceAtLeast(1)
    // Which account, when more than one is signed in.
    val label = request.optString("accountLabel").takeIf { request.has("accountLabel") && it.isNotBlank() && it != "null" }
    val replaces = request.optBoolean("replaces")
    val time = System.currentTimeMillis()
    val tag = roomTag(account, room)
    val title = roomName ?: senderName

    val me = Person.Builder().setName("You").setKey(account).build()
    val sender = Person.Builder().setName(senderName).setKey(request.optString("sender")).build()
    // The messages already shown for the room stay, newest last.
    val previous = standing(context).firstOrNull { it.tag == tag && it.id == ID_ROOM }
    val style = previous?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it.notification) }
      ?: NotificationCompat.MessagingStyle(me)
    style.conversationTitle = if (direct) null else title
    style.isGroupConversation = !direct
    val message = NotificationCompat.MessagingStyle.Message(text, time, sender)
    message.extras.putString(EXTRA_EVENT_ID, event)
    // What an event says, in place of the "Encrypted message" shown for it,
    // only while that is still shown: one read or dismissed stays away.
    val replaced = if (replaces) style.messages.indexOfFirst { it.extras.getString(EXTRA_EVENT_ID) == event } else -1
    if (replaces && (previous == null || replaced < 0)) return true
    // Told again (a push handed over again before it was recorded): it shows
    // already, and is neither added nor sounded a second time.
    if (!replaces && style.messages.any { it.extras.getString(EXTRA_EVENT_ID) == event }) return true
    if (replaced >= 0) {
      val before = style.messages[replaced]
      val again = NotificationCompat.MessagingStyle.Message(text, before.timestamp, before.person)
      again.extras.putString(EXTRA_EVENT_ID, event)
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
    val notification = NotificationCompat.Builder(context, channel)
      .setSmallIcon(R.drawable.dirac_notification)
      .setStyle(style)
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
    send(context, tag, ID_ROOM, notification)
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
    send(context, tag, ID_INVITES, notification)
    postSummary(context, account, accountName, channel, tag, "Invitations")
    return true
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
      .setContentText("Notifications work. New messages show up like this.")
      .setPriority(priority(channel))
      .setContentIntent(open)
      .setAutoCancel(true)
      .build()
    send(context, "test", ID_TEST, notification)
    return true
  }

  // Android before 8 takes the priority from each notification, not its channel.
  private fun priority(channel: String) = when (channel) {
    CHANNEL_DIRECT, CHANNEL_MENTIONS, CHANNEL_CALLS -> NotificationCompat.PRIORITY_HIGH
    CHANNEL_SILENT -> NotificationCompat.PRIORITY_LOW
    CHANNEL_BACKGROUND -> NotificationCompat.PRIORITY_MIN
    else -> NotificationCompat.PRIORITY_DEFAULT
  }
}
