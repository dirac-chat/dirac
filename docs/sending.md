# Sending messages

This document describes what happens in Dirac between pressing send and the message appearing as sent: the outbox in the page, the backend's send queue, ordering, failures, what survives a reload or restart, edits, and logout. Submission starts in `submit` in `web/src/app/features/room/RoomInput.tsx`. The outbox state lives in `web/src/app/state/outbox`, its driver and card in `web/src/app/features/outbox`, and the send queue in `backend/core/src/account/send_queue.rs` on top of matrix-rust-sdk's.

UI strings are quoted with ASCII punctuation. The app renders typographic dashes and ellipses.

## Principles

- The composer frees on submit, never on completion. Messages can be sent back to back.
- A text message appears in the timeline as soon as the send queue has it. A file appears on the outbox card while it is prepared, and in the timeline, with its upload's progress, once it is handed over (see "Two stages").
- Messages sent from one tab arrive in the order they were sent, per room (see "Ordering" for what this does not cover).
- A message in the send queue that cannot go out for lack of a connection waits and goes out by itself when the connection returns.
- Failure is visible and recoverable with one press. A message that failed for good is never sent again without a user action.
- What was sent survives a reload, a crash or a restart once it is written down: in the send queue, or in the journal while it is still in the outbox (see "Journal" and "After a reload or restart" for the conditions).

## Two stages

A message passes through two stages.

1. **The outbox** (in the page). A message with files waits here while the page reads the files for what their events need (dimensions, blurhash, thumbnails) and hands each file to the backend. A text message waits here only when something sent before it in the same room is still in the outbox. The outbox shows its messages as cards between the timeline and the composer.
2. **The send queue** (in the backend). Once the backend has an event it is the send queue's: it uploads the file, encrypts the event for the room and sends it, across restarts. The timeline shows the event from the moment it is queued, with an upload's progress, and the event turns into the sent message when the homeserver confirms it.

A text message with nothing in front of it goes straight to the send queue. If the backend refuses it before the queue takes it, the failure is only logged; nothing shows in the timeline.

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
- Each event has its own transaction ID, chosen when the entry is created and kept across restarts. When an event is handed over again under its ID, the backend answers "already there" if its send queue still holds the event. If the event already went out and left the queue, it is queued again under the same ID: the homeserver's deduplication of transaction IDs, which is per device and not guaranteed forever, normally keeps it from posting twice, but a file is uploaded again.

## The outbox card

- One card per entry, in submission order, newest at the bottom. A card for another view is tagged "in thread" or "in main chat".
- A card shows up to four thumbnails (then "+N"), the text or the file names, its state, and a cancel button.
- States: "Preparing..." (or "Preparing N files..." for the files not handed over yet), "Sending..." for a text message, "Waiting for the message above" while an earlier entry of the room is in the way, and for a file that goes up directly (see "Large files") "Uploading..." until the first progress report, then "Uploading x%".
- A failed entry reads "Failed - {reason}", or "Failed - too large for your homeserver", with Retry and Remove. Retry picks up at the first event the backend does not have yet.
- Files the backend already has also show in the timeline. The card keeps their thumbnails and names until the whole entry has left it.

## In the timeline

- A queued file shows "Waiting to upload", then "Uploading x%" with a progress bar, then "Sending", and can be canceled from there.
- A failed message shows "Failed to send", or "Too large for your homeserver", with Retry and Delete.
- Delete or cancel withdraws a message that has not gone out. When it is too late, because the event is already on its way, Dirac says so and the message arrives as sent.

## Ordering

- Entries of one room go one after the other: an entry's events are handed to the send queue only after every earlier entry of that room is handed over.
- A text message sent while an entry of its room is in the outbox becomes an entry of its own behind it, so it never overtakes the files sent before it.
- A failed entry holds back the entries behind it until it is retried or removed. In the send queue, a failed event likewise holds back what follows it in its room until it is retried or deleted.
- Rooms do not wait for each other.
- The outbox orders what one tab sends. Each tab has its own outbox, so a text sent from a second tab of the same account can reach the send queue while the first tab is still preparing a file, and arrive before it.

## Connection and retries

- Nothing needs a connection to be sent: the send queue holds what it cannot send yet.
- A failure the SDK calls recoverable (no connection, a homeserver that is down) stops the room's queue. The backend starts it again after a pause that grows while the room keeps failing (5 s, 10 s, 30 s, then every 60 s), and not before the sync has left its offline state. Pressing Retry starts it at once, except before the first sync of the run has been applied, when the release of the queue starts it.
- A request refused because the access token expired is sent again by the SDK once the token is refreshed.
- Any other failure is final for that event until the user retries or deletes it.

## Large files

- In a browser the send queue keeps a file in IndexedDB until it is uploaded. A file over 100 MiB is uploaded directly from the card instead, with its progress and a cancel button. It stays on the card until the upload has finished, and only then is the event handed to the send queue and shown in the timeline. The desktop and Android apps keep files in their own stores and go direct only when storing a file fails.
- A direct upload is not the send queue's: if it fails, also for lack of a connection, its entry fails and needs Retry.
- A direct upload that the closing of the app cuts off starts over at the next start when its entry was written down (see "Journal"), and is lost otherwise. The card says which.

## Journal

The journal is the page's record of what the user asked to send, until the backend has it.

- It is the IndexedDB database `dirac-submissions`. A record holds the room, the thread, the text, the reply, the transaction ID of each event and how many of them the backend has. The files are kept in a store of their own, each written once.
- It is written when the user presses send, trimmed as each event is handed over, and deleted once the last one is.
- An entry whose files total more than 256 MiB is not written down. It is sent from memory, and its card reads "Keep Dirac open until this is sent".
- A record belongs to the session that wrote it. When a new session of the same account takes up the journal, it deletes the old session's records. Records are also deleted with the account.
- An entry is lost on a restart if it had not been written down yet: the write starts when the user presses send, and the composer is cleared before it is committed.
- A record holds the plaintext of files bound for encrypted rooms, as the SDK's own stores do for queued uploads.

## Encrypted or in the clear

What leaves for a room goes encrypted whenever the room reads as encrypted. It goes in the clear only when the homeserver itself answered, since this run started, that the room has no encryption (a 404 with `M_NOT_FOUND` for its `m.room.encryption` state event), and this client does not expect the room to be encrypted. In every other case the send is refused: the message stays in the send queue, and the queue tries it again by itself after 5, 10, 30 and then every 60 seconds, unless the refusal needs the user (below). This holds at the moment the client decides; a homeserver or another member can change the room after it. The decision is the fork's `Room::encryption_state_for_sending` (`crates/matrix-sdk/src/room/mod.rs`); the expectations are `Client::expect_room_encryption` and its neighbors (`crates/matrix-sdk/src/client/encryption_guards.rs`).

- A room is expected to be encrypted when this client created it with encryption (`room.create`, and the SDK's `create_room` and `create_dm`, which the verification of another user uses) or turned encryption on (`setState` of `m.room.encryption` with the empty state key, `Room::enable_encryption`), until its encryption event is known here. An `m.room.encryption` event with another state key is not the room's encryption and is not waited on.
- The state store keeps one record per room (`dirac.room_encryption.<room ID>`): expected, or an encryption write with the content it was begun with, written before the write is sent (nothing is sent if the store cannot keep it). A record that cannot be decoded holds that room alone; a store that cannot be read holds every room until it can, with "this device's storage cannot be read", and the queue retries.
- An encrypted creation is kept in the store (`dirac.encrypted_creates`, with the rooms the client knew when it started) before its request goes, and nothing is created if the store cannot keep it. The room's own record replaces it once the room is known; if writing that record fails, the creation stays, and after a restart a room this account created that the client did not know before is held until it is known as encrypted. A creation refused by the homeserver is forgotten; one that failed otherwise may have made a room and stays.
- While an encrypted room is being created, a send into a room this client did not know when the creation started waits until the creation returns, up to 20 seconds. The verification request to another user goes into a direct chat it just created only once that room is known as encrypted.
- An older version kept one list of expected rooms (`dirac.expected_room_encryption`). It is taken over at the first send: each room gets a record of its own, as "encryption was being turned on", and the list goes. If the list, or the list of creations, cannot be decoded, the rooms with something in the send queue get that record, so that what was queued never goes in the clear, and the value goes.
- A send that decided to go in the clear reads the room and the expectations again before it goes, and decides again if anything changed meanwhile.
- "Not found" counts only with HTTP 404. Asking the homeserver drops any earlier "not encrypted" before the answer arrives: only a valid 404 to this question gives it back, never an answer that fails on its way or one whose content cannot be read. Any failure of the lookup, and no answer within 20 seconds, refuses the send in a way the queue retries.
- Seeing a room's encryption ends what was expected of it, and drops what the homeserver said of it before under the same lock, so that a send that read the room just before its encryption arrived cannot pair that with the emptied expectations. It ends nothing of another room: a creation that may have made the room only stops holding that room.
- Two writes of a room's encryption at once each end on their own: a refusal of one forgets only the record it wrote, never what the other wrote after it, such as "expected" once the other was taken.

When turning encryption on was cut off (Dirac closed during the write, or its answer was lost), the room keeps its write record. The next send asks the homeserver: if the room is encrypted, the message goes encrypted; if the homeserver says it is not, the send writes the encryption again with the content the user asked for, which the user authorized when they began it, and then goes encrypted. Meanwhile the message shows "turning on encryption in this room" and the queue retries. If the homeserver refuses that write, the message shows "only a room administrator can turn on encryption in this room"; a refusal then says nothing about the first write, so the room stays held. The send queue keeps the reason with the held message, so after a restart it says the same and offers the same actions.

A room held without a write Dirac can finish by itself (a record that cannot be read, a record taken over from the older list, a creation that may have made it) shows "encryption was being turned on in this room and is not on" on the message. Its actions are **Finish enabling encryption** (`room.finishEncryption`: turns encryption on with the default settings, then retries the message), **Move to an encrypted room** (text messages: the text goes into the composer of an encrypted room the user picks, to review and send there, and the held message is removed), and Delete. A move is written down on the device (`localStorage`, cleared with the account) before the held message is removed: a reload puts the text back in that composer until something is sent from it, and a move cut off before the message was removed is finished by the message's row, found by its transaction ID, when it shows again. Nothing in these paths sends the message in the clear. v1.9.x held nothing for this.

Sent in the clear by design:

- The reason of a deletion. Matrix has no encrypted redactions, and v1.9.x sent it in the clear too. This covers deleting a message from its menu and `/delete ... -r <reason>`, which sends its redactions through `raw.request`.
- Reactions: their key and the event they react to. The SDK sends them so, and v1.9.x did the same.
- State events, such as the room's name and topic.
- `raw.request` forwards a request as it is given; only the backend's own sends go through the decision.

Windows that remain:

- The homeserver's "not encrypted" has no time limit. It holds until the account's membership changes, the room's encryption event arrives, Dirac restarts, or an encryption write or creation of this client that may have taken effect drops it. If another member turns encryption on after that answer, messages go in the clear until the sync brings the event. A lookup right after joining could answer "not found" before the homeserver has the room's state; this was not seen on Synapse, Tuwunel or Continuwuity.
- A store that lost both the room's state and the expectations asks the homeserver again, as for any room.
- What was decided is what goes: an HTTP retry of the same request (up to three tries) sends the same body, even if encryption was turned on meanwhile. A new attempt of the queue decides again.
- A creation that may have made a room holds every room this account created that the client did not know when it started, each until it is known as encrypted. Another encrypted room of the account, made on another device, does not tell which room the creation made, so the creation stays until the store has the record of the room it returned; one that never returned stays until the store is cleared. A room created unencrypted by this client afterwards is not held by it; one created unencrypted from another device after it is, and shows Finish enabling encryption.
- An older list that cannot be decoded identifies no room: a room with nothing queued then is decided as usual from then on, also if a write of its encryption was cut off before.
- Offline, or with a homeserver that keeps failing the lookup, messages wait with Retry; queued messages older than seven days are dropped at the next start. A file sent directly, outside the queue, fails with an error instead.
- The SDK's widget driver sends a delayed message event as it is given; Dirac's call policy allows only the delayed leave of the device. The widget driver's redaction leaves out the reason.

## After a reload or restart

- At start the outbox takes up the records left by an earlier run of the session, oldest first, and prepares and hands over what is left under the same transaction IDs. Nothing of the room is sent until it has, so that nothing overtakes those messages.
- Another open tab of the same account takes up the records of a tab that closed, when it next becomes visible.
- The send queue is held at the start of a run until the first sync has been applied, so that what was queued earlier is sent with the rooms' current state (whether a room is encrypted above all). Offline, it stays held until the connection returns.
- Records older than 7 days are dropped from the journal when it is read, and requests older than 7 days are dropped from the send queue when the backend starts.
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
