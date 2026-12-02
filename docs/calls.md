# Calls

This document describes calls in Dirac: what runs where, starting and joining a call, ringing in direct chats, what the room and the room list show, how the RTC transport is found, and what is specific to the desktop apps. The backend side is in `backend/core/src/account/call.rs` (the widget driver and the transports) and `rings.rs` (incoming calls); the web side is in `web/src/app/plugins/call` and `web/src/app/features/call`.

## How a call runs

- Calls use Element Call (`@element-hq/element-call-embedded`, bundled with the web client, without its source maps). It runs as a widget in an iframe of the app's own origin.
- The Matrix side of the widget is matrix-rust-sdk's widget driver, run by the backend for as long as the `call` stream is open. The page relays the widget's messages both ways without reading them (`CallBridge.ts`): to the driver with `call.fromWidget`, back on the `call` stream.
- Element Call is given the room's full member list before it starts, waiting at most five seconds for it; in a large room on a slow homeserver the call starts without it, and the list comes in meanwhile.
- The page answers a few widget actions itself: joining, hanging up, closing, muting and staying on screen.
- The backend answers a few widget requests itself instead of the driver:
  - the RTC transports (see "Transports");
  - avatars, as checked raster thumbnails (PNG, JPEG, GIF or WebP, 400 pixels, at most 2 MiB), because the widget turns what it gets into an address of the app's own origin;
  - LiveKit token requests that name another room, which are refused.

  Every message the widget sends with `api: "fromWidget"` goes through these checks, as the driver takes every such message for a request.
- The widget is granted a fixed list of capabilities, scoped to the account's own user and device: reading the room state a call needs, writing the account's own call memberships and no one else's, sending rings, the room events of a call, and the to-device messages that carry the call's encryption keys.
- Element Call is pinned to compatibility mode (`web/element-call/config.json`, `matrix_rtc_mode`), which every homeserver takes.
- One account has one call at a time, whichever window hosts it: every tab of a browser shares the account's device, and two widgets on one device would write the same call membership. A second `call` stream fails with `conflict` while another connection has one open, and the room says "You are in a call in another window".

- A call's widget that goes away without leaving, when its tab closes while another tab keeps the backend, or when a new call of the same connection takes its place in another room, leaves the call through the backend: the backend keeps the membership the widget last wrote without a delay, and sends an empty one for it. Homeservers without delayed leaves (MSC4140) would otherwise keep the account in the call until the membership expires. When the backend itself stops (the last tab closes, the app quits), the homeserver's delayed leave is all there is.

## Starting and joining

- Every room and direct chat has a call button in its header. It shows how many people are in the room's call, and reads "Start Call" or "Join Call". A call starts with the microphone, camera and sound as the user last left them.
- The button is disabled, with the reason as its tooltip, when:
  - calls are disabled in the desktop app's settings;
  - the system's web engine cannot make calls (see "Desktop apps");
  - the room's permissions do not let the account write its call membership;
  - the account is in a call in another room;
  - this device is in the room's call from another window;
  - there is no call to join and the homeserver names no LiveKit transport.
- Rooms Dirac creates let every member join a call (`allowCallsForMembers`): once the room is made, its power levels are read back and written with the call membership's level lowered to the members' level, and nothing else changed. Sending that level in `power_level_content_override` instead would replace the homeserver's whole map of event levels, and with it the levels that keep power levels, history visibility, encryption, server ACLs and upgrades for admins. In other rooms the room's power levels decide.
- A voice room is its call: opening it shows the call, and clicking its row again once it is open joins the call.
- In any other room the call opens in place of the room's timeline while the account is in it. "Open Chat" in the header puts the room's messages beside the call, or on a phone in place of it.
- A start that fails before Element Call connects is tried again with a new widget, three attempts in all, after 1 s and 3 s, because some homeservers' LiveKit token service turns down valid tokens now and then. The call view says "Couldn't connect - retrying (attempt n of 3)..." and, at the end, "Call failed after 3 attempts".

## Ringing

- Starting a call in a direct chat rings the other person: Element Call sends an RTC notification of type `ring` (`m.rtc.notification`, or the MSC4075 name).
- A ring is live while all of these hold: it is from someone else, its lifetime has not run out, the room has a call going on, the account is not in that call from any device, nobody of the account declined it, and the room is not muted. The backend checks live rings again every second and carries them on the `incomingCalls` stream, oldest first.
- A ring rings for two minutes at most, whatever lifetime it names. A room rings once: a newer ring there replaces the one before, so a call started again does not ring twice. A ring whose room still shows no call ten seconds after it arrived stops, because the call ended. A decline is kept for two minutes, since its ring may be read after it.
- Rings come from the events of the syncs after the first, as notifications do; encrypted ones once they can be read. Push rules are not consulted. A room that starts ringing is readied as if it were about to be opened, so that its call memberships are known when the ring is answered.
- Every window shows a card with the caller and Decline, Voice and Video. One window claims the ring (as for notifications, see `docs/notifications.md`) and plays the ringtone, made with Web Audio, and shows a system notification "Incoming call" when notifications are on and the window does not have the focus. A browser keeps the sound of a page nobody has touched yet suspended: the ringtone asks it to play, and plays from the next touch or key on.
- Rings show for the account on screen only.
- Declining sends an RTC decline (`m.rtc.decline`, or the MSC4310 name): the ring stops on every device of the account's, and the caller learns of it.
- Answering joins the call and opens the room. A ring for the call being joined stops at once.

## In the room list

- A room with a call going on shows who is in it, a few faces and how many, on its row, for every room, not only voice rooms.
- A room's call comes from its members' call memberships (`RoomCall`: participants, devices, whether this device is in it, and the call's intent when the members agree). Memberships run out by the clock with nothing else changing, so the backend summarizes the rooms with a call again every 60 s.

## Transports

- `call.transports` returns the homeserver's RTC transports (MSC4143). When the homeserver has no LiveKit transport, or the request fails, the LiveKit foci named in `.well-known` are added (`org.matrix.msc4143.rtc_foci`, on the server name's host first, without the port a server name may carry, then the homeserver's). The SDK alone falls back only when the endpoint does not exist.
- Malformed LiveKit entries are left out, so that a broken first entry is not the one Element Call picks.
- Calls can be started when one of the transports is LiveKit's in a shape Element Call can use. The page asks once per account and asks again a while after a failure.

## Desktop apps

- The main window is given the microphone, the camera and screen capture without a prompt of the app's own, unless calls are disabled in the desktop settings; then the webview asks as before. Requests of other windows, and other kinds of request, go the webview's own way.
- "Disable Calls" in the desktop settings is a hard stop: with it on, the Element Call widget never loads, because WebRTC can reveal the real IP address whatever proxy is set. While the desktop settings load, calls count as disabled.
- macOS: the app holds the camera and microphone entitlements of the hardened runtime (`src-tauri/Entitlements.plist`), and `Info.plist` gives the reasons macOS shows when it first asks.
- Linux: WebKitGTK ships with media capture and WebRTC off, so the app turns both on for the main window. The app needs WebKitGTK 2.38 or newer, which has the WebRTC setting. Where the system's WebKitGTK was built without WebRTC, as on Ubuntu, the call button and the call view say that this system cannot make calls.

## Android

- The app declares the camera, the microphone (`RECORD_AUDIO`) and `MODIFY_AUDIO_SETTINGS` in its manifest, through `scripts/prepare-android.mjs`, with the camera and microphone features marked as not required. When Element Call asks for the camera or the microphone, the webview asks Android for the matching permission, the first time with the system's dialog, and grants the page what the person allowed.
- There is no foreground service during a call, so Android may stop the microphone and the camera while the app is in the background.

## Several tabs and updates

- A window in a call keeps the account's backend workers running when a newer version of the app opens in another tab: the workers stop for the newer build only once no tab is in a call. The older worker tells the newer one why it waits, and the newer tab says "A call is going on in another Dirac tab; this tab opens when the call ends". Its start goes on by itself once the older worker lets go, with nothing to reload.

## Automated test coverage

- `call.browser.mjs` places calls between two accounts with real media in the browser. None of the test homeservers offers a call transport, so `support/rtcProxy.mjs` stands in front of the homeserver and offers one JWT service as its only transport. It runs on every test homeserver: a room made in the app keeps every power level the homeserver gives a room except the call membership's, then a start whose first two token requests the JWT service turns down and that connects on a retry, join, media both ways and leave in a room, a call tab closed while another tab stays open, then a ring declined and a ring answered in a direct chat.
- The desktop suite has a call step, with WebKit's mock capture devices standing in for a camera and a microphone (`DIRAC_TEST_MOCK_MEDIA`, debug builds only). Where the system's WebKitGTK has no WebRTC, the step checks that the call button is disabled.
- The bundles suite opens a newer build while a tab of the older one is in a call, and checks that the newer tab says it waits and starts once the call ends.
- The Android suite's call step starts a call in the app, allows the permissions in the system's dialogs, and has the second account join from the web client in a browser, which must receive the phone's audio.
