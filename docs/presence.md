# Presence

This document describes how Dirac shows whether other people are online and what it tells the homeserver about the user. The backend side is in `backend/core/src/account/presence.rs` and the protocol in `backend/protocol/src/presence.rs`. On the web side, `web/src/app/hooks/useUserPresence.ts` opens the streams, `web/src/app/hooks/presenceState.ts` decides what an answer shows, the member list is `web/src/app/features/room/MembersDrawer.tsx`, profiles are `web/src/app/components/user-profile/UserRoomProfile.tsx`, and the account's own presence is `web/src/app/features/presence/OwnPresence.tsx`.

UI strings are quoted with ASCII punctuation. The app renders typographic dashes and ellipses.

## Principles

- Presence does not come with simplified sliding sync, so the backend asks the homeserver about one user at a time (`GET /_matrix/client/v3/presence/{userId}/status`).
- It asks only while presence is on screen: a member list or a profile, in a window that is not hidden, with Settings > General > Show Presence on. The subscriptions of the `presence` stream are that demand; with none open, the backend asks the homeserver nothing about anyone.
- A homeserver never sees more than five presence requests a second from one account, and never more than six repeat checks a minute.
- A failed request never turns a known state into a guess. The last answer stays in the backend, marked `stale`, and the page stops showing it as current.
- The account's own presence is what Dirac 1.9 showed: online for as long as the account syncs and a window shows it, visible or not. Dirac never tells the homeserver "unavailable" from an idle timer, nor "offline" on its way out.

## What is shown

| Homeserver's state | Label | Badge |
| --- | --- | --- |
| `online` | "Active" | success color |
| `unavailable` | "Busy" | warning color |
| `offline` | "Away" | soft, secondary color |

A state the Matrix spec does not name, which a homeserver of its own may send, shows as `unavailable`.

- A profile shows the badge, with the user's status message when there is one, whenever the homeserver has presence for the user: any state but `offline`, or `offline` with a last-active time or a status message. An `offline` answer with neither is how a homeserver answers for a user who never had presence, and gets no badge.
- In the member list, members the homeserver has not answered for yet show as offline. In the list of joined members, everyone not known to be online or busy is grouped under "Offline", in the order the list is sorted by, also while a search narrows it.
- Members of a homeserver that keeps no presence, and users the account may not see (Synapse answers 403 for someone the account shares no room with, Continuwuity 404 for someone who never set any), are `unknown` and show as offline.
- An answer marked `stale`, because the user's last check failed or because checks went unanswered for two minutes (see "Failures and limits"), shows as offline until a check succeeds again.
- With Show Presence off, the list and profiles show no presence, the list has no "Offline" group and nobody is dimmed, and the page opens no `presence` stream. The account's own presence is told as before.

## Asking about other users

Every window of the account shares one schedule.

- **Filling.** Users never asked about are asked about first: those shown right now (a profile, the rows of a list in view), then the other joined members of the open lists, the senders of the room's latest 100 events first and then by power level. An open list reads its room's members again at most every 10 s. Invited members are asked about while their rows are in view.
- **Rechecking.** Users already known are asked about again at most six times a minute in all, the most overdue first, and a recheck that is due goes before the filling, so a member who is active goes on being checked beside a long first sweep of a large room. A user shown is due again 30 s after an `online` or `unavailable` answer, 2 minutes after an `offline` one and 10 minutes after an `unknown` one. A member of an open list who is not shown is due again after 2 and 10 minutes; one the homeserver keeps no presence for is not asked again.
- **Activity first.** A member who sends a message, a read receipt or a typing notice in an open list's room, and a user whose profile opens, goes ahead of the other rechecks once their answer is older than 30 s. This is a recheck like any other and counts against the six a minute.
- **Pace.** All checks together, the account's own included, are at most five a second and at least 220 ms apart, with at most two under way and each limited to 20 s.
- Answers about up to 10,000 users are kept; those no list wants are dropped first.
- The rows in view settle for 300 ms before the backend hears of them, so scrolling does not reorder the checks many times a second. A page that becomes hidden closes its presence streams at once, because a background WebView may run no timer until it is shown again; otherwise a stream closes 100 ms after nothing needs it. On Android, the checks also stop as soon as the app goes to the background, because a frozen page may never say it is hidden.

## Failures and limits

- A 429 pauses every presence request of the account, its own included, for as long as the homeserver says, or 30 s when it does not say. A pause is never shortened and has no upper bound; a second limit can only make it longer.
- A failure of the homeserver or the network pauses the checks for 5 s, doubling up to 5 minutes. A failure about one user alone is retried for that user later, starting at 30 s.
- When checks have gone unanswered for 2 minutes, failing or waiting out a limit, every answer is marked `stale` and the page stops showing it as current. The first answer that comes back clears the outage.
- A homeserver found to keep no presence is not asked again, and everything shown is cleared to unknown. It is found by reading the account's own presence back after its first tell: Synapse with presence off answers a bare `offline` (no last-active time) right after the account said it was online, and Tuwunel and Continuwuity refuse with 403. An `offline` read before anything was told is not enough, because an account that never had presence reads the same; the first tell decides.
- A read back that fails, or is limited, is done again later.

## The account's own presence

- Each window that shows the account subscribes to `ownPresence` for as long as it is open, hidden and minimized windows included. The account is online while at least one such window is open and its sync runs; that is the only state Dirac tells.
- The sliding sync request carries the presence parameter: `online` while a window shows the account, `offline` for an account no window shows, such as one signed in beside the one in view. Only Tuwunel applies it. Dirac recognizes Tuwunel once per session by its `/_tuwunel/server_version` endpoint, which other homeservers do not have. There it tells `online` once, as below, because the parameter takes effect only from the next sync request and the first ones went out before a window showed the account, and leaves it to the sync from then on.
- On any other homeserver, including when that check fails, Dirac tells `online` with `PUT /presence/{userId}/status` at once and again every 25 s, because Synapse marks a device offline about half a minute after it last heard from it outside a classic `/sync`, and simplified sliding sync is not one.
- Each tell first reads the account's presence and sends the status message it found, because Synapse clears a status message that a change leaves out and another client may have set one. A read that fails sends nothing, and no status message is kept from one tell to the next. The API has no conditional change, so a status message set elsewhere in the one round trip between the read and the change is put back to the one read. Continuwuity answers 404 for the presence of an account that shares no room, its own included; the change then carries no status message and clears one set elsewhere, which nobody could read.
- When the last window closes, the app quits, or the sync stops (as on Android once the app pauses it in the background), nothing more is told, and the homeserver takes the account offline after its own timeout, as it did for Dirac 1.9. Synapse does so within about a minute; Tuwunel and Continuwuity can take much longer.
- A change of windows or of the sync waits 500 ms before it is looked at, so that a window replacing another, as in a reload, changes nothing.
- The account's rows and profile show what the homeserver answers when the account's presence is read back, as for any other user.

## Automated test coverage

- `backend/core/src/account/presence.rs` has unit tests for the schedule: the paces, rechecks beside a long sweep, activity first, outages, limits that are never cut short, a homeserver without presence, and the read back.
- `backend/core/tests/live.rs` checks against real homeservers that the account stays online while a window is hidden and that nothing is told after the last window closes, that a status message set by another session survives the heartbeat and is never written after a failed read, that a limit on the account's own requests pauses every check, and that a homeserver with presence off clears what is shown. These tests use their own accounts and clean them up.
- `web/tests/members.browser.mjs` checks presence in the member list and on profiles through a proxy that counts the presence requests the homeserver receives, the account staying online while the page is hidden, and Show Presence turned off and on. The desktop suite checks that the account stays online while its window is unmapped; the Android suite records what another account sees while the app is in the background, checks that it never goes back to online once offline there, and that it is online again when the app is opened.
