# Sending messages

This document describes what happens in Dirac between pressing send and the message appearing as sent: the outbox in the page, the backend's send queue, ordering, failures, what survives a reload or restart, edits, and logout. Submission starts in `submit` in `web/src/app/features/room/RoomInput.tsx`. The outbox state lives in `web/src/app/state/outbox`, its driver and card in `web/src/app/features/outbox`, and the send queue in `backend/core/src/account/send_queue.rs` on top of matrix-rust-sdk's.

UI strings are quoted with ASCII punctuation. The app renders typographic dashes and ellipses.

## Principles

- The composer frees on submit, never on completion. Messages can be sent back to back.
- A message appears in the timeline at once, and a file with its upload's progress.
- Messages of one room arrive in the order they were sent.
- A message written while offline waits and goes out by itself when the connection returns.
- Failure is visible and recoverable with one press. A message that failed for good is never sent again without a user action.
- What was sent survives a reload, a crash or a restart, until the homeserver has it or the user withdraws it.

## Two stages

A message passes through two stages.

1. **The outbox** (in the page). A message with files waits here while the page reads the files for what their events need (dimensions, blurhash, thumbnails) and hands each file to the backend. A text message waits here only when something sent before it in the same room is still in the outbox. The outbox shows its messages as cards between the timeline and the composer.
2. **The send queue** (in the backend). Once the backend has an event it is the send queue's: it uploads the file, encrypts the event for the room and sends it, across restarts. The timeline shows the event from the moment it is queued, with an upload's progress, and the event turns into the sent message when the homeserver confirms it.

A text message with nothing in front of it goes straight to the send queue.

## Submit

Submitting with staged files does nothing, and consumes nothing, when:

- a staged item is still held for a compression decision (it is not yet converted or compressed);
- a staged item is at or above the homeserver's upload limit (`m.upload.size`), so that "Compress to send" stays reachable.

Otherwise the staged files, the composer text and the reply draft become one outbox entry, and the editor, the upload board and the reply draft are cleared in the same step.

With a slash command in the composer, the files are sent without text and the command runs on its own.

## Events produced

| Entry | Events, in order |
|---|---|
| One file, no text | The file. |
| One file with text | The file with the text as its caption (`body`; `filename` stays the file name). |
| Several files, no text | One event per file. |
| Several files with text | One event per file, then one `m.text` event with the text. |

- A reply relation rides the event that carries the text. Without text it rides the first file.
- Every event carries `m.mentions`, empty when nobody is mentioned. A reply without text mentions the author of the replied-to message, unless that is the user.
- Each event has its own transaction ID, chosen when the entry is created and kept across restarts. An event the homeserver already has is answered as already there and never posted twice.

## The outbox card

- One card per entry, in submission order, newest at the bottom. A card for another view is tagged "in thread" or "in main chat".
- A card shows up to four thumbnails (then "+N"), the text or the file names, its state, and a cancel button.
- States: "Preparing..." (or "Preparing N files..."), "Sending..." for a text message, "Waiting for the message above" while an earlier entry of the room is in the way, and "Uploading x%" for a file that goes up directly (see "Large files").
- A failed entry reads "Failed - {reason}", or "Failed - too large for your homeserver", with Retry and Remove. Retry picks up at the first event the backend does not have yet.
- Files the backend already has leave the card and show in the timeline.

## In the timeline

- A queued file shows "Waiting to upload", then "Uploading x%" with a progress bar, then "Sending", and can be canceled from there.
- A failed message shows "Failed to send", or "Too large for your homeserver", with Retry and Delete.
- Delete or cancel withdraws a message that has not gone out. When it is too late, because the event is already on its way, Dirac says so and the message arrives as sent.

## Ordering

- Entries of one room go one after the other: an entry's events are handed to the send queue only after every earlier entry of that room is handed over.
- A text message sent while an entry of its room is in the outbox becomes an entry of its own behind it, so it never overtakes the files sent before it.
- A failed entry holds back the entries behind it until it is retried or removed. In the send queue, a failed event likewise holds back what follows it in its room until it is retried or deleted.
- Rooms do not wait for each other.

## Connection and retries

- Nothing needs a connection to be sent: the send queue holds what it cannot send yet.
- A failure the SDK calls recoverable (no connection, a homeserver that is down) stops the room's queue. The backend starts it again after a pause that grows while the room keeps failing: 5 s, 10 s, 30 s, then every 60 s. Pressing Retry starts it at once.
- Any other failure is final for that event until the user retries or deletes it.

## Large files

- In a browser the send queue keeps a file in IndexedDB until it is uploaded. A file over 100 MiB is uploaded directly from the card instead, with its progress and a cancel button, and handed to the send queue once it is up. The desktop and Android apps keep files in their own stores and go direct only when storing a file fails.
- A direct upload that the closing of the app cuts off starts over at the next start when its entry was written down (see "Journal"), and is lost otherwise. The card says which.

## Journal

The journal is the page's record of what the user asked to send, until the backend has it.

- It is the IndexedDB database `dirac-submissions`. A record holds the room, the thread, the text, the reply, the transaction ID of each event and how many of them the backend has. The files are kept in a store of their own, each written once.
- It is written when the user presses send, trimmed as each event is handed over, and deleted once the last one is.
- An entry whose files total more than 256 MiB is not written down. It is sent from memory, and its card reads "Keep Dirac open until this is sent".
- A record belongs to the session that wrote it. Another session ignores it, and it is deleted with the account.
- A record holds the plaintext of files bound for encrypted rooms, as the SDK's own stores do for queued uploads.

## After a reload or restart

- At start the outbox takes up the records left by an earlier run of the session, oldest first, and prepares and hands over what is left under the same transaction IDs. Nothing of the room is sent until it has, so that nothing overtakes those messages.
- Another tab of the same account takes up the records of a tab that closed.
- The send queue is held at the start of a run until the first sync has been applied, so that what was queued earlier is sent with the rooms' current state (whether a room is encrypted above all). Offline, it stays held until the connection returns.
- Requests older than 7 days are dropped, both from the journal and from the send queue.
- The browser asks before a tab is closed, and the desktop app asks before it quits, while a message is not yet written down or a direct upload is under way.

## Edits

- Saving an edit sends it through the backend. A failed save shows "Failed to send edit" and leaves the draft in the editor so it can be saved again.
- Editing a message that has not gone out yet changes the queued message.

## Logout

- When a session ends and the account stays, everything the send queue held for it is deleted, the bytes of queued files included, so that none of it goes out in a later session. An upload in flight is stopped; an event already in flight cannot be called back.
- Direct uploads are abandoned at logout, and removing the account deletes its journal records.

## Not covered by the outbox

- Commands that only change the message, such as an emote or a notice, are sent as text messages and follow the text path above.
- Commands that perform an action run directly. They have no card.
- Poll creation is sent directly from its dialog.
