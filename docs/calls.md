# Calls

This document describes calls in Dirac: what runs where, starting and joining a call, ringing in direct chats, what the room and the room list show, how the RTC transport is found, and what is specific to the desktop apps. The backend side is in `backend/core/src/account/call.rs` (the widget driver and the transports) and `rings.rs` (incoming calls); the web side is in `web/src/app/plugins/call` and `web/src/app/features/call`.

## How a call runs

- Calls use Element Call (`@element-hq/element-call-embedded`, bundled with the web client, without its source maps). It runs as a widget in an iframe of the app's own origin.
- The Matrix side of the widget is matrix-rust-sdk's widget driver, run by the backend for as long as the `call` stream is open. The page relays the widget's messages both ways without reading them (`CallBridge.ts`): to the driver with `call.fromWidget`, back on the `call` stream.
- Element Call is given the room's full member list before it starts, waiting at most five seconds for it; in a large room on a slow homeserver the call starts without it, and the list comes in meanwhile.
- The page answers a few widget actions itself: joining, hanging up, closing, muting and staying on screen.
- Each call has an ID the page cannot guess, and the backend takes the widget's messages (`call.fromWidget`) only from the connection that hosts the call's stream. Until the stream has started, the page keeps at most 64 of the widget's messages (256 Ki characters), and answers a request beyond that with an error.
- The backend answers a few widget requests itself instead of the driver, each only once the driver has granted the matching capability, at most four at once and 32 waiting per call, and none outliving the call:
  - the RTC transports (see "Transports");
  - avatars, only the room's own or one of its joined or invited members', as checked raster thumbnails (PNG, JPEG, GIF or WebP, 400 pixels), read no further than 2 MiB, because the widget turns what it gets into an address of the app's own origin;
  - LiveKit token requests, refused unless they name the call's room, this device's member ID, and a JWT service the homeserver offers or a participant's membership names.

  Every message the widget sends with `api: "fromWidget"` goes through these checks, as the driver takes every such message for a request.
- The widget is granted a fixed list of capabilities, scoped to the account's own user and device: reading the room state a call needs, writing the account's own call memberships and no one else's, sending rings, the room events of a call, and the to-device messages that carry the call's encryption keys. The backend narrows them further (`call_scope.rs`):
  - to-device messages carry only the call's encryption keys, go only to devices that hold a call membership in the room, never to every device of a user, and name the call's room; incoming ones reach the widget only when they name the call's room and come from a member of it;
  - a redaction may only take back an event the call sent;
  - a delayed event may only be this device's empty call membership, and a delayed event may only be restarted, sent or canceled by the call that scheduled it;
  - the SDK gives the widget an OpenID token only once capabilities are agreed, and sends to-device messages encrypted whenever the widget asks for it, in an unencrypted room too.
- A key the SDK could not deliver, because the device's keys were not known yet, is sent to that device again after 2, 5 and 15 s: Element Call takes it as delivered.
- Element Call keeps its own log in the app's storage (`logs-element-call`); nothing of it is sent anywhere, and Dirac deletes it when a call ends and when the app starts.
- Element Call is pinned to compatibility mode (`web/element-call/config.json`, `matrix_rtc_mode`), which every homeserver takes. Version 1.9.3 used compatibility mode too, and offered the newer Matrix 2.0 mode only in Element Call's developer settings, on a homeserver that supports sticky events (MSC4354). Dirac does not offer it.
- One account has one call at a time, whichever window hosts it: every tab of a browser shares the account's device, and two widgets on one device would write the same call membership. A second `call` stream fails with `conflict` while another connection has one open, and the room says "You are in a call in another window".

- A call's widget that goes away without leaving leaves the call through the backend (`membership.rs`): when its tab closes while another tab keeps the backend, when a new call takes its place, when the account signs out, or when the backend stops. The backend clears only this device's own call memberships, never one the widget names, and only while the homeserver still holds one. One room has one owner at a time: a new call there waits for a leave under way, and a leave not yet sent gives way to the new call. A failed leave is tried again with growing waits, and the room is kept in the account's store until the homeserver shows no membership of this device there, so that the next start leaves it if the app stopped first. Signing out, and a backend that stops, end the call and wait up to 5 s for the leave first. Homeservers without delayed leaves (MSC4140) would otherwise keep the account in the call until the membership expires, about four hours after the join.
- Leaving the client, by signing out or through a session that ended, leaves the call and removes its widget, as the page reload that ended a session did in version 1.9.3.

## Starting and joining

- Every room and direct chat has a call button in its header. It shows how many people are in the room's call, and reads "Start Call" or "Join Call". A call starts with the microphone, camera and sound as the user last left them.
- The button is disabled, with the reason as its tooltip, when:
  - calls are disabled in the desktop app's settings;
  - the system's web engine cannot make calls (see "Desktop apps");
  - the room's permissions do not let the account write its call membership;
  - the account is in a call in another room;
  - this device is in the room's call from another window;
  - there is no call to join and the homeserver names no LiveKit transport.

  A voice room's Join button and its row follow the same rules.
- Rooms Dirac creates let every member join a call (`allowCallsForMembers`): once the room is made, its power levels are read back and written with the call membership's level lowered to the members' level, and nothing else changed. Sending that level in `power_level_content_override` instead would replace the homeserver's whole map of event levels, and with it the levels that keep power levels, history visibility, encryption, server ACLs and upgrades for admins. Matrix has no conditional write, so a change someone else makes to the new room's power levels between the read and the write is lost; only the room's creators can make one then. When the write fails, the room is still created, and the create dialog says that its members cannot join its calls yet, with Try Again and Open the Room. Spaces have no calls and are left as they are. Direct chats are not changed: in those the room's power levels decide, as in rooms made elsewhere.
- A voice room is its call: opening it shows the call, with each participant marked who joined for a voice call, and clicking its row again once it is open joins the call.
- In any other room the call opens in place of the room's timeline while the account is in it. "Open Chat" in the header puts the room's messages beside the call, or on a phone in place of it.
- A start that fails before Element Call connects is tried again with a new widget, three attempts in all, after 1 s and 3 s, because some homeservers' LiveKit token service turns down valid tokens now and then. The call view says "Couldn't connect - retrying (attempt n of 3)..." and, at the end, "Call failed after 3 attempts".

## Ringing

- Starting a call in a direct chat rings the other person: Element Call sends an RTC notification of type `ring` (`m.rtc.notification`, or the MSC4075 name).
- Only a ring in a direct chat with its sender is taken in: the account's direct chats name the sender for the room, and nobody else is in it. It must not have run out or been declined, must not be older than the room's last ring, and one sender rings one room at most three times in ten minutes. Rings from ignored users are dropped.
- A ring is live while all of these hold: its lifetime has not run out, its sender is in the room's call, the account is not in that call from any device, nobody of the account declined it, the sender is not ignored, and the room is not muted. A ring the account answered, declined or that ran out never rings again. The backend checks live rings again every second and carries them on the `incomingCalls` stream, oldest first.
- A ring rings for two minutes at most, whatever lifetime it names, counted from when it arrived as well as from its own timestamp. A room rings once: a newer ring there replaces the one before, so a call started again does not ring twice. A ring whose room still shows no call ten seconds after it arrived stops, because the call ended. A decline is kept for two minutes, since its ring may be read after it.
- Rings come from the events of the syncs after the first, as notifications do; encrypted ones once they can be read. Push rules are not consulted. A room that starts ringing is readied as if it were about to be opened, so that its call memberships are known when the ring is answered.
- Every window shows a card with the caller and Decline, Voice and Video. Voice and Video are disabled, with "You don't have permission to join calls here.", while the account's level does not let it join the room's calls. One window claims the ring (as for notifications, see `docs/notifications.md`) and plays the ringtone, made with Web Audio, when Notification Sounds are on, and shows a system notification "Incoming call" when notifications are on and the window does not have the focus. A browser keeps the sound of a page nobody has touched yet suspended: the ringtone asks it to play, and plays from the next touch or key on.
- Rings show for the account on screen only.
- Declining sends an RTC decline (`m.rtc.decline`, or the MSC4310 name). The card says "Declining…" until the homeserver has it, and shows the error if it fails. The account's other Dirac devices stop ringing once they receive the decline, and the caller's Element Call ends the call it started.
- Answering joins the call and opens the room. A ring for the call being joined stops at once.

## In the room list

- A room with a call going on shows who is in it, a few faces and how many, on its row, for every room, not only voice rooms.
- A room's call comes from its members' call memberships (`RoomCall`: participants, devices, whether this device is in it, the call's intent when the members agree, and the participants all of whose memberships say they joined for a voice call). Memberships run out by the clock with nothing else changing, so the backend summarizes the rooms with a call again every 60 s.

## Transports

- `call.transports` returns the homeserver's RTC transports (MSC4143). When the homeserver has no LiveKit transport, or the request fails, the LiveKit foci named in `.well-known` are added (`org.matrix.msc4143.rtc_foci`, on the server name's host first, without the port a server name may carry, then the homeserver's). The SDK alone falls back only when the endpoint does not exist.
- Malformed LiveKit entries are left out, so that a broken first entry is not the one Element Call picks: each address an entry names must be an http(s) address (or ws(s) for an SFU), with a host. A `.well-known` list without a usable LiveKit entry gives way to the next place asked.
- The three attempts of a start ask for the same transports: they help against a JWT service that fails now and then, not against one that is down.
- Calls can be started when one of the transports is LiveKit's in a shape Element Call can use. The page asks once per account and asks again a while after a failure.

## Desktop apps

- The app's own page is given the microphone, the camera and screen capture without a prompt of the app's own while it has a call open, and the camera alone while the QR code scanner is open (`media_permission.rs`); the page says when either opens and closes. Any other page, any other time, and every capture request while calls are disabled in the desktop settings, is refused. Other kinds of request go the webview's own way. The webview does not say which frame asks, so Element Call's frame and the app's page count as one.
- WebKitGTK with mock capture devices grants them without asking the app, so the desktop suite checks the app's answers through a command that only debug builds have.
- "Disable Calls" in the desktop settings is a hard stop: with it on, the Element Call widget never loads, because WebRTC can reveal the real IP address whatever proxy is set. While the desktop settings load, calls count as disabled.
- macOS: the app holds the camera and microphone entitlements of the hardened runtime (`src-tauri/Entitlements.plist`), and `Info.plist` gives the reasons macOS shows when it first asks.
- Linux: WebKitGTK ships with media capture and WebRTC off, so the app turns both on for the main window. The app needs WebKitGTK 2.38 or newer, which has the WebRTC setting. Where the system's WebKitGTK was built without WebRTC, as on Ubuntu, the call button and the call view say that this system cannot make calls.

## Android

- The app declares the camera, the microphone (`RECORD_AUDIO`) and `MODIFY_AUDIO_SETTINGS` in its manifest, through `scripts/prepare-android.mjs`, with the camera and microphone features marked as not required. Requests go through the same rule as on the desktop: only the app's own page, while a call or the QR code scanner is open. Then the webview asks Android for the matching permission, the first time with the system's dialog, and grants the page what the person allowed.
- There is no foreground service during a call, so Android may stop the microphone and the camera while the app is in the background.

## Several tabs and updates

- A window in a call keeps the account's backend workers running when a newer version of the app opens in another tab: the workers stop for the newer build only once no tab is in a call. The window holds the workers before the call's stream opens, and lets go when the call ends, when the tab closes, and when its connection to the workers closes. The older worker tells the newer one why it waits, and the newer tab says "A call is going on in another Dirac tab; this tab opens when the call ends". Its start goes on by itself once the older worker lets go, with nothing to reload.

## Automated test coverage

- `call.browser.mjs` places calls between two accounts with real media in the browser, on every test homeserver. Of the test homeservers only Synapse offers a call transport, and its JWT service turns the test accounts away, so with `DIRAC_TEST_RTC_FOCUS` `support/rtcProxy.mjs` stands in front of the homeserver and offers that JWT service as its only transport; without it the suite uses the homeserver's own transport, and leaves out the step that needs the proxy. Without two test accounts it fails rather than pass having checked nothing. What it prints names no homeserver, account or room. The steps:
  - a room made in the app keeps every power level the homeserver gives a room except the call membership's;
  - a start whose first two token requests the JWT service turns down connects on a retry;
  - a ring in a room that is not a direct chat with its sender does not ring;
  - join, video both ways, and audio heard both ways (its loudness, not only a live track), Element Call's controls, and its log store gone after the call;
  - a call tab closed while another tab stays open leaves at once, and leaves another device's membership of the account alone;
  - a voice room in a call in one tab offers no second join in another;
  - a last tab closed in a call is left when the app starts again;
  - in an encrypted direct chat: a ring without the level to answer, a ring declined (the caller's call ends) and a ring answered, heard both ways;
  - signing out in a call leaves it within seconds, and signing in again finds no call left over.
- The desktop suite checks local capture only, not a call between two people: with WebKit's mock capture devices standing in for a camera and a microphone (`DIRAC_TEST_MOCK_MEDIA`, debug builds only), the call shows local video and writes the membership, and the app's answers to capture requests are checked with no call open, with a call open, and with the QR scanner open. Where the system's WebKitGTK has no WebRTC, the step checks that the call button is disabled.
- The bundles suite holds the backend from a tab as a call does, without placing one, opens a newer build, and checks that the newer tab says it waits and starts once the hold ends.
- The Android suite's call step starts a call in the app, allows the permissions in the system's dialogs, and has the second account join from the web client in a browser, which must receive the phone's audio. Without `DIRAC_TEST_RTC_FOCUS` it starts no call, and checks that the call button is on exactly when the homeserver offers a transport itself.
