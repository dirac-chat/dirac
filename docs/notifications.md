# Notifications

This document describes what Dirac notifies a user about and why. It covers the notification levels, per-room settings, mentions and keywords, muting, how per-room settings sync between a user's devices, and how badges and unread counts are derived. The settings and the policy tables live in `web/src/app/notifications`. The page hands this device's settings to the backend (`unreadRules.ts`, the command `notifications.setRules`), which applies them in one place for every tab: `backend/core/src/account/matching.rs` decides what an event does, `unread.rs` turns that into counts, and `notifications.rs` picks what to announce. The sync wire format lives in `web/src/app/state/roomNotificationSync.ts`.

UI strings are quoted with ASCII punctuation. The app renders typographic apostrophes.

## Concepts

Dirac keeps three effects apart:

- **Unread**: an in-app marker that a room has something new.
- **Ping**: a stronger in-app signal. The badge is highlighted and counts toward the ping total.
- **Notification**: delivery outside the app as a system notification, optionally with a sound.

Every incoming message is classified into one outcome. The outcome decides which of these effects apply.

## Which events are evaluated

- Evaluated: `m.room.message`, `m.sticker`, poll start events and `m.room.create`. An `m.room.encrypted` event is evaluated once it is decrypted.
- Never evaluated: the user's own events, redacted events, reactions, `m.reference` relations, membership events, and events in spaces.
- Edits (`m.replace`) are never regular messages. They are checked only for newly added mentions and keywords. See "Edits".
- A plain thread reply (thread relation with `is_falling_back: true`) counts toward unread state and badges. It does not produce a system notification or a sound.

## Room classes

Regular-message levels are set per room class. A room is a 1-to-1 chat when it is listed in the user's `m.direct` account data. It is encrypted when it has an encryption state event.

| Class | Key | Settings label | Default level |
|---|---|---|---|
| 1-to-1 chat | `dm` | 1-to-1 Chats | Sound |
| Encrypted 1-to-1 chat | `encrypted_dm` | 1-to-1 Chats (Encrypted) | Sound |
| Room | `room` | Rooms | Unread |
| Encrypted room | `encrypted_room` | Rooms (Encrypted) | Unread |

## Regular message levels

| Level | Value | Room unread | Numbered badge | Ping | Bubbles up | System notification | Sound |
|---|---|---|---|---|---|---|---|
| Sound | `notify_loud` | yes | yes | yes | yes | yes | yes |
| Silent | `notify_silent` | yes | yes | 1-to-1 chats only | yes | yes | no |
| Unread | `show_unread` | yes | no | no | yes | no | no |
| Nothing | `ignore` | yes | no | no | no | no | no |

- "Bubbles up" means the room marks its parent spaces and the Home and Direct icons, and stays visible when its list section is collapsed.
- Nothing keeps the unread marker on the room itself and nowhere else. It does not hide typing indicators, and mentions still break through.

## Special messages

A message is special when it matches at least one of these kinds.

| Kind | Key | Trigger | Default level |
|---|---|---|---|
| Mention User ID | `user_mention` | `m.mentions.user_ids` contains the user's ID | Sound |
| Contains Displayname | `display_name` | The text contains the user's display name | Sound |
| Contains Username | `username` | The text contains the localpart of the user's ID | Sound |
| Mention @room | `room_mention` | `m.mentions.room` is `true` | Silent |
| Contains @room | `at_room` | The text contains `@room` | Silent |
| Keyword Matches | `keyword` | The text matches a configured keyword | Silent |

Both forms of `@room` count only when the sender may notify the whole room: the room's `notifications.room` power level, as the specification's `.m.rule.roomnotif` push rule asks. Until the room's power levels are known, nobody is.

Each kind has one of four levels.

| Level | Value | Message highlight | Ping badge | Bubbles up | System notification | Sound |
|---|---|---|---|---|---|---|
| Sound | `notify_loud` | yes | yes | yes | yes | yes |
| Silent | `notify_silent` | yes | yes | yes | yes | no |
| Unread | `show_ping` | yes | yes | yes | no | no |
| Nothing | `disable` | no | no | no | no | no |

Rules:

- A special match replaces the regular result, whatever the regular level is. A mention in a room at Nothing still pings.
- When several kinds match, the strongest of their levels wins. The order is Nothing, Unread, Silent, Sound.
- When the result is Nothing, the room itself is marked unread and nothing else happens. The message is not evaluated again as a regular message.
- `m.mentions` is authoritative for direct mentions when the event has it. An event without `m.mentions` counts as a direct mention only if its HTML body links to the user's ID with a `matrix.to` link outside reply quotations and code.
- The display name is the user's name in that room. If the room has none, the global profile name is used.
- A direct user-ID mention is always highlighted in the timeline, even at Nothing. Timeline highlight does not depend on mute, focus or sound.

## Text matching

Names, `@room` and keywords are matched against the text a reader sees.

- For HTML messages (`format` is `org.matrix.custom.html`) the text comes from the sanitized `formatted_body`. Reply quotations (`mx-reply`) are removed. Image alt text is included. Block elements and line breaks separate words.
- For plain messages the text is `body` with a leading reply fallback removed.
- Text and query are normalized to Unicode NFC, whitespace is collapsed, and matching ignores case.
- A whole-word match must not touch a letter, digit, combining mark or underscore on either side. `test` matches "test" and not "testament".
- Display name, username and `@room` always use whole-word matching.
- Keywords use the "Keyword matching" setting: `whole_word` (default) or `substring`.
- Empty names and empty keywords never match.

## Per-room settings

Each room has a notification menu with four controls.

| Control | Options |
|---|---|
| Any message | Usual, Sound, Silent, Unread, Nothing |
| Mentions and keywords | Usual, Sound, Silent, Unread, Nothing |
| Let @room notify you | toggle, on by default |
| Mute this room | toggle |

- Any message at Usual inherits the global level of the room's class.
- Mentions and keywords at Usual inherits each kind's global level. Any other choice applies to every kind in that room.
- Let @room notify you, turned off, ignores `room_mention` and `at_room` in that room. A message that matches nothing else is then handled as a regular message. Direct mentions, names and keywords are unaffected.
- Mute this room overrides the other three controls.
- A room whose controls are all at Usual, with @room on and the mute off, has no stored override. An empty override is never stored.
- Overrides are stored per account on the device, under the local storage key `roomNotificationOverrides<userId>`.

## Muting

A muted room produces nothing:

- no unread marker, badge or ping, and nothing bubbles up;
- no system notification and no sound, including for mentions;
- no typing indicator in the room list;
- the room shows a mute icon.

While a room is muted the other controls stay visible but disabled. Their selections are kept and apply again when the room is unmuted.

Nothing and Mute this room differ. A room at Nothing keeps its own unread marker and mentions still break through. A muted room is fully silent.

## Delivery

A system notification or sound is delivered only when all of these hold:

- The event arrives live, after the first sync of the run. History and the first sync never notify.
- The user is not already looking at it. Nothing is delivered while the window is focused and either that room or the inbox notifications page is open.
- The outcome asks for it (see the level tables).
- The device switch is on: "Desktop Notifications" (`showNotifications`, default on, needs the system permission) or "Notification Sound" (`isNotificationSounds`, default on).
- It has not been delivered for that event already. Notification and sound are each delivered at most once per event ID; each tab remembers what it delivered for an hour.
- With the app open in several tabs, one tab delivers each event: the tabs claim it through Web Locks, and a focused tab gets a 250 ms head start. In a browser without Web Locks every tab delivers it: the notification's tag keeps the banners to one, but the sound can play more than once.

Details:

- Encrypted events are evaluated after decryption.
- The system notification shows the room's name as title and what the message says as body, after its sender's name unless the room is a direct chat. The backend writes the text once for every platform (`Notification.text`, `backend/core/src/account/notification_text.rs`): the message's own text, or its kind ("Sent an image", "Poll: …"). With "Show Message Content" (`showNotificationContent`, one setting for every platform, default on) off, the body is "New message from {sender}", and a notification on the screen loses its text at once.
- A message whose key does not come within ten seconds is told as "Encrypted message", where an ordinary message of its room notifies. Once the key is here, the text takes that place silently in the same notification, if it is still shown; a key that comes after it was dismissed shows nothing on the desktop.
- A deleted message's notification closes, and so does that of an edit of it.
- A new notification replaces the previous one. Clicking it opens the room at the message, in the account it was for.
- In the Linux desktop app the app shows the system notification itself, under its own name, because WebKitGTK shows none of the page's (`src-tauri/src/linux_notifications.rs`). The page names only the event, or the account for invitations; the app shows nothing while the setting is off or for an event the backend did not announce, and writes the title and body itself, with the same words (`src-tauri/src/shell_notifications.rs`, which the Windows and macOS apps share). It keeps one notification per room and ten at most, over one connection to the notification server, each call with a five-second deadline. It closes a room's notification when the room is read or left, an account's when it signs out, all of them when the setting goes off, and at start what the last run left. The notification server's own sound is off: the page plays Dirac's. A click brings the window back, also from the tray, and opens the room at the message, in its account, or the account's invitations; under Wayland the window takes the focus only when the notification server hands over an activation token with the click.
- The system notification itself is silent. Dirac plays its own sound.
- In the Android app the app shows notifications itself, natively, for every signed-in account, also while the page does not run (`backend/host-tauri/src/notifier`, `src-tauri/plugins/tauri-plugin-notifier`). The page only tells it the device switches, which it keeps, and what is on screen; nothing is shown for the room in front, or for any room while the inbox's notifications are open, while the app is on screen. Each room has one conversation notification with its latest messages (sender and text, or "New message" when "Show Message Content" is off), each account's are grouped under a summary that names the account, and the room's count is the notification's number. On the lock screen it names only the room and how many messages are new. Invitations have one notification per account. The call the user is in has a notification of its own, silent, for as long as the call goes on (`docs/calls.md`, Android); a tap on it opens the call. Sounds come from Android's notification channels, which the user can tune: Direct messages, Mentions and keywords, Rooms, Silent messages (Silent, and every message while "Notification Sound" is off), Invitations, New sign-ins, Calls (an incoming call while Dirac is not in front, see `docs/calls.md`). An event is shown once, also across restarts and when both a push and the sync bring it (a ledger of event IDs in the app's private data, kept two weeks, forgotten with the account); one announced before it could be decrypted is replaced, silently, once its text is known, while its notification is still shown. A room read (here or elsewhere) or left closes its notification, and an announcement of an event the room held when it was read shows nothing. With more than one account signed in, each notification names its account (its display name, or its Matrix ID when two accounts share one). A tap opens the notification's account at the room and the message (`useSwitchAccount`), an account's group opens its Home and invitations its invitations, also when the tap started the app. Dirac asks for Android's permission once, the first time an account is open after sign-in; Settings shows the permission and the channels turned off in Android's settings, the "Show Message Content" switch, a test notification, and for each account whether its notifications arrive while Dirac is closed (its pusher).
- On an iPhone or iPad the system shows a notification for each push of the homeserver, through the gateway (`gateway/README.md`) and Apple's push service, before the app hears of it and whether it runs or not. It says only that there is a new message, with no sender, room, account or text: the gateway knows none of these. iOS then lets the app run for a moment, a few times an hour and never once the user swiped it away. The app has the backend judge the event as on Android and takes away what does not notify by this device's rules or was read elsewhere; what it could not tidy then goes when it opens. While the app is on screen a push shows as a banner, but not for the room in front, and only after its event was judged. Because a push shows without asking the app, an account that is not to notify on this device has no pusher at all, nor has any while notifications are off or iOS does not allow them; with sounds off the pusher asks for none. The app asks for the permission once, after the first sign-in. A tap opens the account and the room at the message, also when it starts the app. The number on the icon counts the rooms with something unread that notifies and the invitations, of every account that notifies here: with one account the homeserver's own count comes with each push, with several the app sets the sum when it runs. A verification request wakes the app silently, which then shows its own notification. A copy of the app signed under another bundle ID has no pushes.
- Invites are separate. A new invite shows an "Invitation" notification and plays the invite sound, subject only to the two device switches.
- Email notifications are sent by the homeserver through an email pusher (`kind: email`, `app_id: m.email`). They follow the account's push rules, not the levels above.

## Edits

- An edit never counts as a regular message. Names and `@room` text in an edit do not notify.
- A direct mention notifies when the edit event's own `m.mentions.user_ids` contains the user.
- A keyword notifies only when the new content matches a keyword that the previous revision did not. The previous revision must be known locally.
- An edit is ignored when its sender differs from the original sender or the original is redacted. For delivery it is also ignored when a newer edit already exists.
- For badges, a mention or keyword introduced by an edit stays until it is read or a later edit removes it. The badge entry belongs to the original message.

## Badges and unread counts

Each room has a `total` (badge count) and a `highlight` (ping count).

- The backend computes both from the unread events this device holds, each counted with this device's settings: an ordinary message by its room's level, a message that names the user by the level of what names them. Every event held is looked at, however far back.
- `total` counts unread events whose outcome shows a badge. `highlight` counts those that ping. In a 1-to-1 chat every message that notifies is a ping.
- The unread replies of a room's threads count toward the room.
- A message counts as its latest edit reads. An edit of a message that was already read counts only for what it adds. An edit of a message not held counts on its own content, as in v1.9.3; once an earlier count knew who sent the message, only that sender's edits count, and the newest of them decides.
- An event this device cannot decrypt counts as the homeserver's push rules say.
- A message found unread stays counted when the SDK unloads it after a gap, until a receipt, the fully-read marker, a message of the user's own, a redaction or the homeserver's notification list reads it. No history is fetched for the counts: the timeline pages back only when the user scrolls.
- Receipts read by place, never by time. A receipt for the whole room reads every event up to it; one for the room's own timeline (`main`) reads the room's own messages up to it, thread roots included, and no thread reply; one for a thread reads that thread up to it and its root. The fully-read marker reads the room's own timeline up to it. A receipt on an event this device does not hold reads only that event.
- A room shows as unread (`dot`) when something counts, when any message is unread (a sealed one too), or when the newest message of its own timeline is read neither by the receipt nor by the fully-read marker.
- Mark as Read puts the receipt and the fully-read marker on one event: the latest by time, as v1.9.3 compared them, of the room's own latest event and the latest reply of each thread the room's count lists as having something unread that notifies; each of those is the latest in its own timeline's order. The room's own event wins a tie. A thread whose newest reply is the user's own is read. Marking a space, Home or Direct Messages marks each room's own timeline only, as v1.9.3 did. A marker on a thread reply stands, for Jump to Unread, for the newest event of the room's own timeline before it, and offers no jump when none is held. A room with no fully-read marker, or one whose marker is on an event this device does not have, offers a jump to the read receipt, as v1.9.3 did, whatever its notification setting.
- A receipt for a thread, or a reply of the user's own in it, reads the thread's root too, as in v1.9.3.

What the homeserver counted is added where the events held cannot say, as v1.9.3 did. The room's own timeline needs it while it is not held back to where it was read (a receipt for the room or for its own timeline, the fully-read marker, the user's join or the room's start) or holds something sealed, and the fully-read marker is not on its newest message.

That count is the one the running sync gives for the whole room, threads included, minus what the unread events held account for by the homeserver's push rules. No request is made for it. Tuwunel and Continuwuity give a right count there; Synapse's sliding sync always gives zero, so on Synapse only the events held count, and a mention further back than those shows once the room's history is loaded. A sealed message held counts as the push rules have it, whatever the homeserver gives. A read made here takes what it read off the homeserver's count at once, until that count moves. A new count is shown as soon as it is made; a room's badge is never held back.

A push's event is placed against the receipts by the events held, then by the homeserver's order of the events after it, then by its record of notifications (`/notifications`). A count of zero never says that it was read. Where none of them can tell, it is told; where the homeserver does not answer, the push is tried again.

A read shows at once and is written until the homeserver takes it. Where another device's marker or receipt has to be placed first and the homeserver cannot be asked for a while, the read waits and the room stays read; it is taken back only when the homeserver refuses it or the order cannot be found out. Marking a list of rooms writes each room on its own, up to what was there when the user asked, and writes nothing for a room whose marker and receipt are there already. A mark the user sets while an older clear waits is not cleared.

A count is worked out against one view of the room: no sync is taken in while a count reads it, and what a count publishes is what it saw. Before the room list has loaded and every sync taken in so far is applied, only rooms a consumer asked for are counted.

- A room the user marked as unread by hand counts as one message.
- Muted rooms and rooms the user has not joined have no unread state. In a room set to Nothing, ordinary unread messages show in its own row only; anything that pings still counts and bubbles up.

Where the counts show:

| Surface | Behavior |
|---|---|
| Room list item | Numbered badge when `highlight` is above zero or the regular level is Sound or Silent. Otherwise a dot. Highlight color when `highlight` is above zero. |
| Spaces, Home, Direct | Sum over their rooms. A room contributes when `highlight` is above zero or its regular level is not Nothing. It adds its number only when it would show a numbered badge itself. |
| Collapsed sections | A room stays visible under the same condition as bubbling. |
| Tab icon and desktop badge | Highlight dot when any room has a ping, neutral dot when any room is unread, plain icon otherwise. |
| Inbox notifications page | Lists unread events whose outcome shows a badge. The homeserver's notification list supplies candidates only; every entry is classified locally. An entry is unread while the room's count has its message unread, or, for a message not held, while no receipt held reads it; one the homeserver's list says was read is read in the room's count too. |

Decrypted content used for these counts stays in memory. It is never written to account data or storage.

## Sync between devices

### What syncs

The per-room overrides sync as this section says. Global levels, keywords and the keyword matching mode are settings of the account and reach its devices with the others, see [settings.md](settings.md). The two device switches stay per device.

Every device syncs them. One on which an earlier version was told not to (`syncRoomNotificationOverrides` false, a value of the device that never syncs) neither pushes nor adopts, and keeps its own overrides until the user presses "Sync across devices" beside the list, in Settings, Notifications.

The overrides travel in two places.

### Account data event

The three Dirac-only controls are stored in the account data event `chat.dirac.room_notifications`.

```json
{
  "rooms": {
    "!abc:example.org": { "regular": "ignore", "special": "show_ping" },
    "!def:example.org": { "suppress_at_room": true }
  }
}
```

| Field | Values |
|---|---|
| `regular` | `notify_loud`, `notify_silent`, `show_unread`, `ignore` |
| `special` | `notify_loud`, `notify_silent`, `show_ping`, `disable` |
| `suppress_at_room` | `true` only; omitted when off |

- An absent room means every control is Usual. A room with nothing set is left out, never stored empty.
- There is no mute field and no version field.
- On read, an unknown level string is treated as absent. A room whose value is not an object is dropped.
- On write, the existing content is kept and only `rooms` is replaced. Unknown top-level fields survive.

### Mute push rule

Mute this room is the standard Matrix mute rule, stored in `m.push_rules` under `global.override`.

```json
{
  "rule_id": "!abc:example.org",
  "conditions": [{ "kind": "event_match", "key": "room_id", "pattern": "!abc:example.org" }],
  "actions": []
}
```

- Read: a room is muted when an `override` rule has a `rule_id` starting with `!`, its `actions` are empty or begin with `dont_notify`, and its first condition is `event_match` on `room_id` with `pattern` equal to the `rule_id`.
- The `!` test matters. Server default rules in the same kind can have the same shape.
- No other push rule is read, written or deleted. This includes `room`-kind rules written by other clients.
- Mute writes the rule above. Unmute deletes the rule only if a mute-shaped rule with that ID exists.
- A mute made in Dirac shows in Element and Cinny, and the reverse. The homeserver stops email notifications and stops counting unread notifications for that room.
- With sync off, a mute made here is local: no rule is written. A mute the account has counts here all the same, wherever it was made. The homeserver sends no push for such a room, so a device could not notify of it whatever it showed; the room shows as muted, counts nothing and lets no call ring. Unmuting it here deletes the account's rule. Nothing else of the room's settings on the account is taken.
- The backend adds the account's mutes to the rules the page hands it (`Rules::with_settings`), from its store at a start and with every change of `m.push_rules`, for every account signed in and for a push without a window. The page shows a room as muted where the backend says so, but hands back only what this device has of its own (`mutesOfAccount.ts`).

### Write order

A push writes the account data event first, and only if the three controls differ. It then sends one request per newly muted room and one per unmuted room, in sequence. Every request is attempted even if an earlier one fails. If any fails, the push counts as failed and the difference is computed again on the next push.

### Reconcile rules

- **Server-truth gate.** Nothing is adopted or pushed until the first live sync. A sync served from the local cache does not open the gate. The switch cannot be turned on before the gate opens.
- **Unsent changes.** From a local change until the account has it, the device keeps a record of it, the picture before the change and the one with it, in the local storage key `roomNotificationsSyncWaiting<userId>`. The record outlasts a restart. While it is there the device does not simply adopt the account: it takes the account's picture, makes its own change to it (each control of each room that was changed) and pushes the result. Changes other devices made meanwhile are kept.
- **Local changes before the gate** are recorded the same way and pushed once it opens. On a device that has not joined, they are pushed only if the reconcile joins it without asking.
- **Remote change** while synced: the device adopts the whole account picture, with its unsent changes made to it. A change to either `chat.dirac.room_notifications` or `m.push_rules` triggers this.
- **Local change** while synced: the device pushes.
- Both are skipped when the two pictures are already equal. This is what stops echoes.
- **Lost storage** (another tab or the user removed what this device stored) is no change and is never pushed. While the joined marker is there, the account's picture is taken again after a second, with the unsent changes whose record is still there made to it. Once the marker is gone too, nothing is adopted or pushed until the next start or until sync is turned on, and unsent changes are given up.
- **Failed push**: the change stays applied and recorded. It is retried after 5 seconds, then after twice as long each time, up to an hour; when the homeserver is reached again; on the next local or remote change; and at the next start.

The account is "never seeded" when it has no `chat.dirac.room_notifications` event and no mute rule, and this device has not joined sync. After the device has joined, an account with neither is read as seeded and empty.

A device has joined once the local storage key `roomNotificationsSyncJoined<userId>` exists. The table below runs when the gate opens and whenever sync is turned on.

| Account | Joined marker | This device | Action |
|---|---|---|---|
| never seeded | any | empty | nothing; set marker |
| never seeded | any | non-empty | push local; set marker |
| has a picture | set | any | adopt the account; with unsent changes, make them to it and push |
| has a picture | unset | empty, or equal to the account | adopt; with changes made before the gate opened, make them to it and push; set marker |
| has a picture | unset | non-empty and different | pending join: ask the user |

While a join is pending the device behaves exactly as if sync were off. If the user then keeps this device's settings, the account keeps the mutes this device showed. What the per-room menu says of Mute this room names this device when sync is off or pending, but not where the mute is the account's (`useMuteStaysHere`): unmuting ends that one everywhere. Where that fails, the room shows as muted again and a bar says so (`ReadFailureToasts`).

### Prompts

The account wins by default, but never silently. The switch never changes on its own. Any dismissal of a prompt is a cancel.

| Prompt | Shown | Primary button | Secondary button |
|---|---|---|---|
| "Which room notification settings should sync?" | Joining in from the settings, unless there is nothing to lose | "Use account settings" | "Use device settings" |
| Same, opening with "This device and your account have different settings." | At startup while a join is pending | "Use account settings" | "Use device settings" |

- There is nothing to lose when the account was never seeded, the device has no overrides, or both sides are equal.
- The join prompt states how many rooms have custom settings on the device and on the account.
- "Use device settings" replaces the settings on all other devices, including which rooms are muted in other Matrix apps. It needs the network. On failure the prompt shows "Couldn't reach your homeserver." and sync stays off.
- The choice applies to the account as it is when the button is pressed.
- Dismissing the startup prompt lasts for the session. It returns on the next launch and the device stays unsynced meanwhile.
- First-run prompts never stack. The order is media auto-load, then sync join, then encrypted link previews.
- Hidden-media lists (`chat.dirac.hidden_media`) sync by the same rules and prompts; of an unsent change, each user and room added or taken out is kept. When both wait for a join, room notifications are asked first.

## Edge cases

- Overrides for rooms the user has left or forgotten stay in the map.
- An override for a room the device does not know yet applies when the room appears.
- Two devices changing overrides at the same moment: the last writer wins. The account data event is always written as a whole map.
- Choosing a side in the join prompt ends the record of an unsent change.
- A muted room's stored selections for the other controls are kept on the account while it is muted.
