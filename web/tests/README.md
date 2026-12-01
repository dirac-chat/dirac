# Browser suites

Each `*.browser.mjs` script in this directory drives a harness page (`<name>.html` with `<name>.harness.tsx`) in a headless Chromium-based browser through Playwright (`playwright-core`, a dev dependency). The harness pages mount the real components against a mocked Matrix client and the local fixtures in `fixtures/`. Only the `app`, `backend`, `crypto`, `inbox`, `join`, `media-filter`, `members`, `notifications`, `packs`, `recovery`, `register`, `room`, `room-settings`, `search`, `search-encrypted`, `senders`, `settings`, `unread` and `verification` suites contact a homeserver and need accounts; what they share is in `support/homeserver.mjs`.

These suites do not run in CI. Run the ones that cover what you changed, and before a release the ones for the areas it touches.

## Running a suite

All commands run from `web/`.

1. Install dependencies: `npm ci`.
2. Start a Vite dev server on the port the suite expects (see the table):

   ```sh
   npx vite --host 127.0.0.1 --port 8082 --strictPort
   ```

3. In a second terminal, run the suite:

   ```sh
   npm run test:pack-media:browser
   node tests/client-layout.browser.mjs
   ```

A suite exits with a non-zero code on the first failed assertion and prints a summary line when it passes.

- **Server address.** Every script has a default address, `http://127.0.0.1:<port>`, and a variable that replaces it. The value is the origin without a path. Any dev server serves every harness page, so one server is enough when the variable points at it: `PACK_TEST_URL=http://127.0.0.1:8080 npm run test:pack-media:browser`.
- **Browser.** Playwright launches an installed browser by channel and does not download one. The default channel is `msedge`. Scripts with a `*_TEST_BROWSER` variable accept another channel, for example `chrome`. The other scripts are fixed to `msedge`.
- **Screenshots.** `pack-management` and `pack-media-latency` write screenshots to `tmp/`, which git ignores. A `*_SCREENSHOT` variable takes a file path and is optional.
- **First run.** Vite can reload the page when it first discovers the dependencies of a worker. If a suite fails with a destroyed execution context right after the server starts, run it again.

## Suites

| Suite | Command | Port | Address variable | Other variables |
| --- | --- | --- | --- | --- |
| android | `node tests/android.app.mjs` | (adb) | | `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS`, `ANDROID_TEST_PACKAGE`, `ANDROID_TEST_ORIGIN`, `ANDROID_TEST_SCREENSHOTS` |
| animation-review | `npm run test:animation-review:browser` | 8082 | `PACK_TEST_URL` | `PACK_TEST_BROWSER` |
| app | `node tests/app.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| avatar-media | `npm run test:avatar-media:browser` | 8087 | `AVATAR_TEST_URL` | `AVATAR_TEST_BROWSER` |
| backend | `node tests/backend.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| client-layout | `node tests/client-layout.browser.mjs` | 8086 | `CLIENT_LAYOUT_TEST_URL` | |
| crypto | `node tests/crypto.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| desktop | `node tests/desktop.webdriver.mjs` | 4444 (tauri-driver) | `WEBDRIVER_URL` | `DIRAC_APP`, `DIRAC_APP_DEV_URL`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS`, `DIRAC_APP_LOG`, `DESKTOP_TEST_SCREENSHOTS`, `XDOTOOL`, `DIRAC_TRACE`, `DIRAC_HANG_DIAG` |
| editor | `npm run test:editor:browser` | 8082 | `EDITOR_TEST_URL` | `EDITOR_TEST_BROWSER` |
| emoji-usage | `npm run test:emoji-usage:browser` | 8089 | `EMOJI_TEST_URL` | `EMOJI_TEST_BROWSER` |
| error-boundaries | `node tests/error-boundaries.browser.mjs` | 8086 | `ERROR_BOUNDARY_TEST_URL` | |
| inbox | `node tests/inbox.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| indexed-mentions | `node tests/indexed-mentions.browser.mjs` | 8083 | `MENTIONS_TEST_URL` | |
| join | `node tests/join.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| media-filter | `node tests/media-filter.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS`, `ROOM_TEST_SCREENSHOT` |
| members | `node tests/members.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS`, `ROOM_TEST_SCREENSHOT` |
| message-edit | `npm run test:message-edit:browser` | 8082 | `EDITOR_TEST_URL` | `EDITOR_TEST_BROWSER` |
| message-index | `node tests/message-index.browser.mjs` | 8083 | `FTS_BENCH_URL` | |
| mobile-surfaces | `node tests/mobile-surfaces.browser.mjs` | 8085 | `MOBILE_SURFACES_TEST_URL` | `MOBILE_SURFACES_SCREENSHOT` |
| notification-highlights | `node tests/notification-highlights.browser.mjs` | 8082 | `NOTIFICATION_TEST_URL` | `NOTIFICATION_TEST_BROWSER`, `NOTIFICATION_TEST_SCREENSHOT` |
| notifications | `node tests/notifications.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| pack-management | `npm run test:pack-management:browser` | 8082 | `PACK_TEST_URL` | `PACK_TEST_BROWSER` |
| pack-media | `npm run test:pack-media:browser` | 8082 | `PACK_TEST_URL` | `PACK_TEST_BROWSER` |
| pack-media-latency | `npm run test:pack-media:latency` | 8089 | `PACK_TEST_URL` | `PACK_TEST_BROWSER` |
| packs | `node tests/packs.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| recent-mentions | `node tests/recent-mentions.browser.mjs` | 8083 | `MENTIONS_TEST_URL` | |
| recovery | `node tests/recovery.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| register | `node tests/register.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER` |
| room | `node tests/room.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS`, `ROOM_TEST_SCREENSHOT` |
| room-display-name | `node tests/room-display-name.browser.mjs` | 8083 | `MENTIONS_TEST_URL` | |
| room-settings | `node tests/room-settings.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS`, `ROOM_TEST_SCREENSHOT` |
| search | `node tests/search.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| search-encrypted | `node tests/search-encrypted.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| search-settings | `node tests/search-settings.browser.mjs` | 8095 | `SEARCH_SETTINGS_TEST_URL` | `SEARCH_SETTINGS_TEST_BROWSER` |
| senders | `node tests/senders.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` (four), `ROOM_TEST_SCREENSHOT` |
| settings | `node tests/settings.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| settings-navigation | `node tests/settings-navigation.browser.mjs` | 8086 | `SETTINGS_NAV_TEST_URL` | |
| sticker-animation | `npm run test:sticker-animation:browser` | 8082 | `PACK_TEST_URL` | `PACK_TEST_BROWSER` |
| timeline-touch | `npm run test:timeline-touch:browser` | 8093 | `TOUCH_TEST_URL` | `TOUCH_TEST_BROWSER` |
| unread | `node tests/unread.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |
| verification | `node tests/verification.browser.mjs` | 8096 | `BACKEND_TEST_URL` | `BACKEND_TEST_BROWSER`, `DIRAC_TEST_HOMESERVER`, `DIRAC_TEST_ACCOUNTS` |

`pack-media-latency` shares `PACK_TEST_URL` with the other pack suites but defaults to port 8089. `message-index` loads the blank page `perf/fts-benchmark.html`, which is why it reads `FTS_BENCH_URL`. `indexed-mentions` and `room-display-name` use the `recent-mentions` harness page, and `sticker-animation`, `animation-review` and `pack-media-latency` use the `pack-media` one.

## What each suite covers

- **android**: the Android app, with the backend running natively in it, against a real homeserver: the UI from Tauri's own origin, login, the room list, a room's history, receiving and sending, a picture and a video through the backend's `dirac-media` scheme, a range request from the start and one from the middle (Android's WebView skips to a range's first byte in the answer itself), a minute of sound (about 11 MB, more than two range answers) played to its end after a seek and seeked again, a 9 MB file that reaches the backend in base64 parts and arrives whole, and an empty file. The long media is sound because the emulator itself sometimes crashes (exit 139) while its WebView plays video. It drives the app's WebView with Playwright's Android support, so the app must be installed and running on a device or emulator that `adb` sees, with fresh data (`adb shell pm clear`), built with a `config.json` in `web/dist` that names only the test homeserver, and able to reach it (`adb reverse tcp:<port> tcp:<port>` for one on the build machine). A release-profile build is what loads the UI from Tauri's origin; a debug build loads the dev server's page (`http://localhost:9080`, which only debug builds give the window's permissions): set `ANDROID_TEST_ORIGIN` to that address to run the suite on one. `ANDROID_TEST_PACKAGE` is the app's identifier, `chat.dirac.dev` by default.
- **animation-review**: animated emoji and reactions whose metadata does not say whether they animate. One size-limited request for the original settles both picture and playback, an oversized original falls back to the still thumbnail, animated AVIF plays, very large animations stay still until hovered, and reduced motion is respected.
- **app**: the real app on the real backend, against a real homeserver. Covers the login page (a wrong password, then the right one), the home list with rooms the account already had, rooms, spaces and direct chats that appear while the app is open, unread marking and "Mark as Read", a rename, opening a room, the space and direct lists, a reload, a second tab and logging out. It needs the same package, homeserver and accounts as `backend`, and replaces `config.json` so that the test homeserver is the only one the app knows.
- **avatar-media**: avatar loading and caching. Covers shared requests, reuse of the memory and disk caches across reloads, remembered failures, no fallback to originals, the per-entry size limit, reduced motion, upload optimization with retry, profile updates, and cache clearing across tabs and at logout.
- **backend**: the real backend, compiled to WebAssembly and running in shared workers, against a real homeserver. Two accounts log in from one tab, a second tab uses the same workers without logging in, messages cross between the tabs, the workers outlive the first tab, a reload restores both sessions, and a removed account disappears with its stores. A logged-out account signs in again on its slot, and a third account, signed out and in again and then removed seconds after its login, waits for nothing at either step. It needs the backend package (`web/backend-pkg`, built from `backend/host-web`), a throwaway homeserver in `DIRAC_TEST_HOMESERVER` and three accounts in `DIRAC_TEST_ACCOUNTS`, and does nothing without them. `BACKEND_TEST_BROWSER` takes a channel, or `chromium`, `firefox` or `webkit` for Playwright's own builds.
- **desktop**: the desktop app itself on Linux, with the backend running natively in it, against a real homeserver. The UI loads from Tauri's own protocol with no service worker; login, the room list, a room's history, receiving and sending, a picture and a room picture through the backend's `dirac-media` scheme, a range request, a video, a 1.5 GB file that attaches at once, an 18 MB file that reaches the backend in parts and arrives whole, an empty file, an encrypted picture and video decrypted by the backend, a reload, and what the page may do with files: it can write where the Save dialog said and nowhere else, and never into the app's own directories. The suite confirms the native Save dialog with `xdotool`; `XDOTOOL` names it when it is not on the path. It drives the app through [tauri-driver](https://v2.tauri.app/develop/tests/webdriver/) and WebKitWebDriver (package `webkit2gtk-driver`) under an X display (`xvfb-run` works). Under WebDriver, WebKit answers the page's file chooser itself with the files sent to the input (Element Send Keys), so no dialog shows. `DIRAC_APP` is the built app (`src-tauri/target/debug/dirac`), best built with a `config.json` in `web/dist` that names only the test homeserver. `DIRAC_APP_LOG` must name where the app's standard error goes, with `RUST_LOG=dirac_host_tauri=debug` for the app: the suite reads from the app's log which media the backend served and which files it took. Give the app fresh data (`XDG_DATA_HOME`) for every run, and its own D-Bus session (`dbus-run-session`): without one, every launch waits about 25 s for the bus to time out. A WebDriver call that gets no answer for 180 s fails the run; `DIRAC_HANG_DIAG` names a program to run first, given the call, to look at the stuck app from outside, and `DIRAC_TRACE=1` prints every WebDriver call as it is made.
- **client-layout**: the mobile navigation between the room list and the timeline: keyboard, a tap on the visible strip of the timeline, swipes in both directions, and index routes.
- **crypto**: the encryption tools of the Devices settings, in the real app against a real homeserver. One device exports its room keys to a password-protected file, a second device of the account imports it (a wrong password first) and reads an encrypted message it could not read before, also after a reload. Resets stopped at the password, or given a wrong one, change nothing on either device; the second, which holds none of the identity's keys, still shows the first as verified. The second device then resets the account's identity (with the password, when the homeserver asks for it) from two windows at once: one window, closed while the reset runs, comes back with the new recovery key, and the other is told that the reset happened elsewhere. The first device verifies itself with that key.
- **editor**: the composer, on desktop and on an emulated Android input path. Covers typing, mention autocomplete by pointer and by keyboard, key events owned by an input method, formatting shortcuts, mention and emoji tokens, the inline emoji board, autocorrect replacements and composition input.
- **emoji-usage**: emoji ranking for messages and reactions, on desktop and mobile. An open surface keeps its order, and the history survives a reload.
- **error-boundaries**: a crash in a panel, an inline area, a background feature, a dialog, a timeline event or a route stays contained and can be retried. Dialogs with nothing focusable open and close without errors.
- **inbox**: the inbox's list of notifications in the real app against a real homeserver. Without invites the inbox opens on it; it lists the unread messages the homeserver notified about as this device's rules list them, with who wrote them (by the default rules, a message in a direct chat and, in a group room, only the one that names the account); "Highlighted" keeps those that ping, which by the default rules are both; a notification opens its room at the message. On a homeserver that keeps no such list (Continuwuity) the page says so and the suite reports `list: not kept by this homeserver`. It needs what `app` needs, and two accounts.
- **indexed-mentions**: Recent Mentions on the real index worker, on desktop and mobile. Covers paging, cancellation, edits, formatted-body parsing in the worker, agreement between the rendered text and the matcher, and the scan controls shown for names that have no searchable token.
- **join**: the ways into a room, in the real app against a real homeserver. An account without rooms creates one, joins a public room by its address after seeing what it is, accepts an invite from someone it shares a room with, declines one from a stranger, starts a direct chat by user ID, creates a space from the sidebar, opens a space on its lobby and joins a room of the space from its card there, and finds a public room in the homeserver's directory, joins it from its card and opens it (on a homeserver that keeps its directory closed, the directory page is only checked to open). It needs what `app` needs, and three accounts.
- **media-filter**: hiding media in the real app against a real homeserver, with browsers as devices of one account. A picture marked as a spoiler is covered until clicked and can be covered again, and so is a spoiler in a message's text; a picture is hidden by hand from its corner and from the message's menu, on that device only. Hiding everything a user posts covers their pictures as "Filtered", including ones that arrive later, and reaches the account's data and the other device while it is open, both from the message's menu and from the user's profile; showing one filtered picture stays on the device that did it, and removing the user from the list in the other device's settings reaches the first. Blocking media in a room puts what had loaded behind "View" and fetches nothing new, on both devices. A device that stops sharing its lists keeps them and no longer follows the account; turned back on, it asks which lists win. A third device with a list of its own asks at once and can replace the account's. A change written by another app is followed, and the lists survive a reload. A device restarted before its last change came back through the sync, on a link that holds the sync back (a proxy in the suite), never takes the list it stored for the account's while it waits. It needs what `app` needs, and two accounts.
- **members**: the member list and user profiles of the real app against a real homeserver. The list opens from the room header with its members under their power tags, closes, and narrows down by search and by membership. A profile opens from the list and from a message, shows the rooms shared with the user, and changes their power. A member is kicked with a reason, banned and unbanned; someone is invited from the room's menu with a reason, and the invitation is taken back. The composer's commands do the same: `/myroomnick`, `/invite` with a reason and `/disinvite`. It needs what `app` needs, and three accounts.
- **message-edit**: editing a message in place: beside an empty composer, saving, a failed save that keeps the draft, retry, cancel, and formatting applied while a save is pending.
- **message-index**: the message index client on OPFS storage: cursor paging, a count that finishes after the first page, count cancellation, ranked search, and a mention scan that resets after an edit.
- **mobile-surfaces**: full-screen pages and drawers on a 390 px viewport, Back handling with the browser and hash routers, nested surfaces, and the desktop presentation of the same components.
- **notification-highlights**: keyword and mention highlighting in rendered messages: links, formatting that splits a word, mention pills, spoilers, code blocks, attributes, reply fallbacks and search highlights.
- **notifications**: notifications in the real app against a real homeserver, with the browser's notifications and sounds replaced by recorders. Nothing is announced for what was there before the app started. A direct message is announced with a sound and without its text, and not while its chat is on screen. An ordinary room announces only a message that names the user. An invitation is announced. Two tabs announce an event once. The tab's icon follows the unread state, and the settings show the notification page. It needs what `app` needs, and three accounts.
- **pack-management**: deleting packs and resetting the personal pack: permissions, confirmation, failures, state that changed elsewhere, bulk deletion with retry, keyboard focus in the confirmation, and the mobile layout.
- **pack-media**: emoji and sticker uploads (optimization, codecs, GIF timing, EXIF orientation, retry, cancel, optimizing an existing pack) and pack media loading (request sharing, cache use, thumbnail fallback, the auto-load setting, reduced motion).
- **pack-media-latency**: pack media loading against real IndexedDB: shared disk reads, persistence, request deadlines, cancellation, scrolling a 400-item drawer at 1000 px and at 390 px with a device scale factor of 2, blocked storage, recovery after failed requests, and cleanup at logout. It prints its timings.
- **packs**: managing emoji and sticker packs in the real app against a real homeserver. The settings of a room list the room's packs; a new pack is made there and reaches the homeserver; a pack opens with its pictures under their shortcodes, and the room's composer offers them. The app's settings show the personal pack and let the packs of rooms be enabled everywhere, which lands in the account's data. It needs what `app` needs. `pack-management` covers the editor itself, against a mocked client.
- **recent-mentions**: the Recent Mentions menu on desktop and mobile: repeated tab switches, arrow keys and dismissal.
- **recovery**: recovery of the encrypted history, in the real app against a real homeserver, with two browsers as two devices of one account. The first sets recovery up, is shown the key once and writes in an encrypted room. The second cannot read the message, is refused a wrong key, and reads the message once it has the right one, also after a reload. It then opens the Devices page of the settings: the three devices of the account with what the account vouches for, a new name for itself that reaches the homeserver, and both other devices signed out at once (with the password where the homeserver asks for it, a wrong one refused first), after which the first browser says that its session has ended. It needs what `app` needs, and an account that has never used encryption.
- **room-display-name**: display names set for one room, in timeline highlights and in Recent Mentions, through renames and the fallback to the global profile.
- **room**: the room view of the real app on the real backend, against a real homeserver. A room opens on its history in order, a message from someone else arrives, and a message written in the composer is sent. Then a reply, an edit, a reaction added to someone else's, a deletion, a picture that loads through the service worker, a file attached and sent with a caption, a typing notice, a thread started from a message, written into, joined by someone else's reply and summed up on the message it hangs off, a poll made from the composer, voted in by both sides and closed, a link to a message from long ago and a click on a quoted one that open the room around that message, the way back to the newest messages, a message pinned from its menu, the list of pinned messages that opens one and unpins one, a room muted from its menu, a room of 130 messages paged back to its first one, and an encrypted room whose text and attachment reach the homeserver only as ciphertext. It needs what `app` needs. `ROOM_TEST_SCREENSHOT` names a file to save a screenshot to.
- **room-settings**: the settings of a room and of a space in the real app against a real homeserver. A room's name and topic are changed, then who may join, who sees its history, encryption (after the warning), a local address and a permission; a space is renamed from its own settings. It needs what `app` needs.
- **search-settings**: the Search settings page on desktop and mobile: the indexed room list, paging that keeps its controls in place, the Index a Room picker, error messages, and Back handling.
- **search**: the message search of the real app against a real homeserver, over rooms that are not encrypted. From the sidebar it searches the rooms of the home list and finds two messages in one room, each with its sender and the match marked, and not the room inside a space; "Global" adds that room; the tab for encrypted rooms finds nothing there (`search-encrypted` covers it); a result opens its room at the message, and the room's header searches that room alone; the home list and the space each have an entry for the search, and the space's search covers the space's rooms. The search is asked again until the homeserver has indexed what was just sent. It needs what `app` needs, and two accounts.
- **search-encrypted**: the search of encrypted rooms, from the index each device keeps, in the real app against a real homeserver, with two browsers as two devices of one account. The first device sets recovery up and writes three messages in an encrypted room; its search finds the two that match, with the match marked, because what a sync brings is indexed as it comes. The second device opens the recovery and finds nothing: its index is empty. It picks the room for indexing in the Search settings, the room's history is fetched and decrypted with the keys from the backup, and the search finds the two messages. A message sent after that is found on both devices, and a result opens the room at the message. It needs what `app` needs, an account that has never used encryption, and a browser that gives the index a private file system: where there is none (WebKit under Playwright), the suite checks that the search says so and reports `index: unavailable`.
- **settings**: the settings of the real app against a real homeserver. A setting kept on the device survives a reload, the account's display name and avatar are changed and the avatar removed, a user is blocked and unblocked, the About page names what the app is built on, and logging out asks first. It needs what `app` needs, and two accounts.
- **settings-navigation**: swiping between the settings menu and its pages on mobile: retained input and scroll position, gestures that must not navigate, history depth, nested surfaces, resizing, the landscape safe area, and the desktop layout.
- **sticker-animation**: stickers and emoji in the timeline paint more than one frame, also while hovered, focused and on a mobile viewport, and show a still frame under reduced motion.
- **timeline-touch**: touch handling on timeline rows, images, avatars, links and reactions: long press, tap, drag, scroll and momentum, a second finger, layout shifts, double tap, and the drawer that a long press opens.
- **unread**: a room that opens with unread messages beginning further back than what it loads, in the real app against a real homeserver. The room offers "Jump to Unread" and "Mark as Read", and is not marked as read just by being looked at while it does. The jump shows the last message that was read with the first new one below it; back at the newest message the offer is not repeated and the room becomes read. A second room is marked as read from where it stands. A room whose newest message is a thread reply is marked as read from its row without being opened. The counts of the room list and the tab's icon: a message in a direct chat is a ping, a muted room shows nothing even for a mention, and a thread reply makes a read room unread until Mark as Read. Rooms read to the end show nothing unread, also after a reload. A room set to ignore its messages shows them in its own row only (not in the Home tab or the tab's icon), and a mention in it everywhere. A setting changed in one tab reaches a second tab, which then cannot hand the backend older rules. A device signed in afterwards finds the rooms read as well, once it holds their messages, and the muted room muted. Badges are read with the pointer off the rows, since a row under the pointer hides its badge. It needs what `app` needs, and two accounts.
- **verification**: verifying a device with another one, in the real app against a real homeserver, with a browser per device of one account. A new device cannot read an encrypted message and asks the first device instead of entering the recovery key (asking again when the first has not heard of it yet). The first says who asks and accepts, both show the same seven emoji, one confirms and waits, the other confirms, and both say that it is done. The new device then reads the message and lists both devices as verified. A third device asks and is declined: it says so and stays unverified. It needs what `app` needs, and an account that has never used encryption.

## Other files

- `notification-badges.bench.ts` is a timing benchmark for unread badge classification, run with `npx tsx tests/notification-badges.bench.ts`. It needs updating before it runs again: its mock room has no `getMember`, which the notification code calls.
- `emoji-preview.html` is a manual harness for the emoji preview and the Emojis drawer. Open it on the dev server; it has no runner script.
- `fixtures/pack-media/` holds generated test images. None of them is user or third-party media.

## Unit tests

`npm test` runs every `src/**/*.test.ts` file with the Node.js test runner through `tsx`, and it does run in CI. These scripts run a subset:

| Script | Area |
| --- | --- |
| `test:avatar-media` | avatar media helpers |
| `test:call` | call plugin |
| `test:emoji-usage` | emoji usage tracking and recent emoji |
| `test:hidden-media` | hidden media rules and spoiler links |
| `test:message-index` | message index |
| `test:outbox` | outbox state |
| `test:pack-management` | pack deletion and reset |
| `test:pack-media` | pack media transfer, cache, codecs and thumbnail policy |
| `test:settings` | settings state (`src/app/state/*.test.ts`) |
| `test:thread-local-echo` | local echo in threads |

A single file runs with `npx tsx --test <file>`.

## Limits

The suites run in desktop Chromium. Touch emulation, a 390 px viewport and an Android user agent are not Android WebView or iOS Safari, and synthetic composition events are not a real soft keyboard. Check these on a device before a release that touches the mobile interface:

- drag, pause, release; fling, stop, hold; deliberate holds on an image, a message and a reaction, also while history is loading
- the system Back gesture and edge swipes
- typing with autocorrect on a soft keyboard
- system notifications and unread badges on Android, Linux and Windows
