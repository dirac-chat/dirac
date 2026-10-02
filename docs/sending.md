# Sending messages

This document describes what happens in Dirac between pressing send and the message appearing as sent. It covers the connectivity gate, text messages, the attachment outbox, ordering, retries, what survives a reload or restart, edits made while sending, and logout. The outbox state lives in `web/src/app/state/outbox`. Its driver and tray live in `web/src/app/features/outbox`. Submission starts in `submit` in `web/src/app/features/room/RoomInput.tsx`.

UI strings are quoted with ASCII punctuation. The app renders typographic dashes and ellipses.

## Principles

- The composer frees on submit, never on completion. Messages can be queued back to back.
- A text message appears in the timeline at once, with no sending indicator.
- A message with attachments is visible while in flight, as a card between the timeline and the composer.
- Failure is loud, persistent and recoverable with one press. It survives a reload until the server confirms the message or the user discards it.
- A message that has reached a final failure is never sent again without a user action.
- Failures are per message. A failed message does not stop later messages from being sent.
- Submission is gated on connectivity. Typing is not.

## Connectivity gate

One shared connection state feeds the composer, the outbox and the global sync banner.

| Signal | Effect |
|---|---|
| Sync state `PREPARED`, `SYNCING` or `CATCHUP` | Connected. |
| Sync state `RECONNECTING`, `ERROR` or `STOPPED` | Disconnected. |
| No sync state yet (startup) | Connected. |
| Browser `offline` event | Disconnected at once, whatever the sync state says. |
| Browser `online` event | The offline flag clears at once and sync is asked to retry now. |
| A connected sync state after a real round trip | Clears the offline flag. |
| A sync state served from the local cache | Recorded, but never clears the offline flag. |

The gate uses sync state, not an operating-system connectivity signal. The sync banner follows the sync state only; the offline flag affects the send gate alone.

While disconnected:

- Typing, staging files and editing drafts all work.
- The send button is disabled. A hint above the composer reads "Offline - will reconnect" when the device is offline, or "Connection lost - reconnecting..." when sync is down.
- Pressing Enter does nothing. The text, the staged files and the reply draft are all kept.
- Stickers, edit saves and poll creation are gated the same way.
- Attachment messages already in flight wait and resume on their own. See "Retries".

## Text messages

On submit, Dirac:

1. Builds the event content, including `m.mentions` and any reply relation.
2. Generates the transaction ID itself and records the send in the journal. See "Journal".
3. Hands the event to the homeserver under that transaction ID.
4. Clears the editor and the reply draft.

The message appears in the timeline immediately. Until the homeserver accepts it, actions that need a server event ID are hidden: react, reply, start a thread, edit, read receipts, copy link and pin.

Stickers follow the same path with event type `m.sticker`.

A reply in a thread appears in the thread view immediately as well. If the thread has not loaded its first page yet, the reply appears when the server echo arrives.

A message keeps its identity across confirmation. Timeline rows are keyed by transaction ID when one is known, so the row is not rebuilt when the temporary ID is replaced by the server event ID.

Plain text does not go through the attachment queue. It posts at once, even while earlier attachment messages are still uploading.

## Failed text messages

### In the same session

- The message stays in place in the timeline and scrolls with it.
- Its body turns to the error color, with no layout shift.
- A row beneath it reads "Failed to send" with Retry and Delete.
- The message menu gains Resend and Delete.
- Retry sends the same event again under the same transaction ID. The row hides while sending and returns if it fails again.
- Delete removes the message and its journal record.

### After a reload or restart

- The message is shown as a card in the tray: "Not sent", with Retry and Delete. Once it is more than a day old the card also shows its age ("Not sent - yesterday", "Not sent - 3 days ago").
- Retry reuses the original transaction ID. If the first attempt did reach the homeserver, the homeserver returns the same event and nothing is posted twice.
- Retry does nothing while disconnected.
- After Retry the card is replaced by the message in the timeline. If it fails again it shows as a failed message there, and its journal record is kept.
- Delete drops the record. The text is not put back in the composer.

Homeserver deduplication is scoped to the sending device and is not guaranteed forever. Stale records therefore also rely on the startup check in "Restore after restart", on the visible age, and on the 7-day expiry.

## Attachments

### Submit

Submitting with staged files is refused, and nothing is consumed, when:

- the client is disconnected;
- any staged item is still held for a compression decision (it is not yet encrypted or converted);
- any staged item is at or above the homeserver's upload limit (`m.upload.size`), so that "Compress to send" stays reachable.

Otherwise the staged files, the composer text and the reply draft are frozen into one outbox entry. The editor, the upload board and the reply draft are cleared in the same step. The entry is recorded in the journal.

With a slash command in the composer, the files are sent without text and the command runs on its own.

As a second line of defense, the outbox never uploads an unencrypted file into an encrypted room. It encrypts the file first, and fails the entry if that is not possible.

### Tray

- One tray per room, between the timeline and the composer. It serves the main timeline and every thread.
- One card per submitted message, in submission order, newest at the bottom.
- The tray grows to 40% of the viewport height and then scrolls internally.
- A card shows up to four thumbnails (then "+N"), the text or the file names, one byte-progress bar for the whole entry, and a cancel button.
- A card for another view is tagged "in thread" or "in main chat".
- Cards in flight are dimmed. Failed and interrupted cards are shown at full strength.

### Entry states

| State | Card shows | Meaning |
|---|---|---|
| `uploading` | "Uploading N of M... x%" | Files are uploading or waiting for a slot. |
| `waitingForConnection` | "Waiting for connection..." | Paused; resumes on its own. |
| `finishing` | "Finishing..." | All files are uploaded. Dimensions, blurhash and thumbnails are produced and the thumbnails uploaded. |
| `sending` | "Sending..." | The events are being issued. |
| `failed` | "Failed - {reason}", Retry, Remove | Final until the user acts. |
| `interrupted` | "Interrupted", Resume, Remove | Restored after a restart; paused until the user acts. |

The card is removed as soon as the events are issued. The messages are then in the timeline and behave like text messages, including the failure row.

### Uploads

- At most 3 uploads run at once across the whole outbox, not per entry or per room.
- An upload that already started while the file was staged is adopted, not restarted.

### Events produced

| Entry | Events, in order |
|---|---|
| One file, no text | The file. |
| One file with text | The file with the text as its caption (`body`; `filename` stays the file name). |
| Several files, no text | One event per file. |
| Several files with text | One event per file, then one `m.text` event with the text. |

- A reply relation rides the event that carries the text. Without text it rides the first file.
- Every event carries `m.mentions`, empty when nobody is mentioned. A reply without text mentions the author of the replied-to message, unless that is the user.
- Each event gets its own transaction ID.

### Cancel

The cancel button aborts running uploads and removes the entry and its journal record. The text and the reply go back to the composer, but only if the composer is empty and no other reply is selected. The text returns as plain text.

## Ordering

- Attachment entries of one room are sent first in, first out. Uploads run concurrently, but an entry's events are issued only after every earlier entry of that room has been issued.
- A failed or interrupted entry does not block the entries behind it.
- Text messages bypass this queue. A text sent after an attachment message can arrive before it.
- Within one entry the events are issued in one step, in the order of the table above.
- Entries of different rooms do not wait for each other.

## Retries

Attachment failures are split by cause.

| Error | Class |
|---|---|
| Aborted or timed-out request | network |
| Connection error | network |
| HTTP status 500 or above | network |
| `M_LIMIT_EXCEEDED` | network |
| No error code and no HTTP status | network |
| Any other error code or HTTP status (for example `M_FORBIDDEN`, `M_TOO_LARGE`) | server |

| Situation | Result |
|---|---|
| Server-class error | `failed` at once, with the server's message. Retry is offered, never automatic. |
| Network-class error while the gate says disconnected | `waitingForConnection`. Resumes when the gate reopens. |
| Network-class error while the gate says connected | `waitingForConnection`, then automatic retries after 2 s and 5 s. A third failure is `failed`. |
| The gate closes while uploading or finishing | `waitingForConnection`. Resumes when the gate reopens. |
| Local encryption failure, or a file over the upload limit | `failed` at once. |

- Resuming after a reconnect is not a resend. The user's intent was given and never withdrawn, so no confirmation is asked.
- Retry and Resume restart only the files that failed. Files already uploaded keep their content URI.
- A manual Retry resets the automatic retry budget.
- A `failed` entry never leaves that state without a user action.

## Journal

The journal is the record of what the user asked to send. It exists so that an unconfirmed message survives a reload, a crash or a restart.

- It is an IndexedDB database named `dirac-outbox`. Records are indexed by user ID.
- A text record is written when a send is issued. It holds the room, the thread, the transaction ID and the complete event content. Its ID is `text:<userId>:<txnId>`.
- A media record is written when an attachment message is submitted. It holds the room, the thread, the text, the reply and the original file of each item. Its ID is `media:<userId>:<entryId>`.
- When an attachment entry reaches the send step, one text record per event is written first, then the events are issued, then the media record is deleted.
- An entry whose files total more than 64 MiB is not journaled. It still sends, but it does not survive a restart.
- Journal writes are best effort. A failed write never blocks or fails a send.

A text record is deleted when:

- the homeserver accepts the event, or the temporary ID is replaced by the server event ID;
- an event arrives from the server carrying the same transaction ID;
- the user deletes the failed message or its tray card.

The journal holds sensitive material: the plaintext original of files bound for encrypted rooms, event content before encryption, and the decryption keys of uploaded attachments. It is treated like the encryption store. See "Logout".

## Restore after restart

At startup Dirac reads the current user's records and processes them oldest first.

| Record | Result |
|---|---|
| Older than 7 days | Deleted unread. |
| Its room is not loaded | Skipped and kept for the next start. |
| Text record whose transaction ID is already in the room | Deleted; the message was delivered. |
| Media record that already has text records for its events | Deleted; the text records take over. |
| Other text record | A "Not sent" card in the tray. |
| Other media record | An "Interrupted" card in the tray. |

- The delivery check looks through the timelines already in memory, newest first, up to 300 events. For a thread message it also checks the thread. Nothing is fetched for it.
- A confirmation that arrives while the journal is being read counts. A card whose message is confirmed later is removed.
- Nothing is resumed automatically after a restart. Sending stale content without asking would be a surprise.
- An "Interrupted" card shows its age once it is more than a day old ("Interrupted - yesterday", "Interrupted - 3 days ago").
- Resume uploads every file again from zero and encrypts it again for the room's current state.
- The restored file is the variant that was staged at submit. The choice between compressed and original can no longer be changed.
- Only one tab restores. Other tabs of the same session skip the restore and still journal their own sends.

In-memory state does not survive. Upload progress, uploaded content URIs of an unfinished entry and the automatic retry count are lost.

## Edits while sending

- Saving an edit is gated on connectivity like any other submission. While disconnected the editor stays open with its text untouched.
- An edit never targets a temporary ID. If the original message is still being sent, the edit waits until the original has its server event ID and is then sent.
- The wait ends as soon as the homeserver accepts the original. It does not need the next sync.
- If the original fails or is discarded, the edit fails. If the original has no server ID after 30 seconds, the edit fails.
- Canceling the edit while it waits sends nothing.
- A failed edit shows an error and leaves the draft in the editor so it can be saved again. Its failed echo is discarded; there is no failed-message row for an edit.
- Edits are not journaled. An unsent edit does not survive a restart.

## Logout

- The journal is purged on logout, for the user who logs out only. Records of other accounts on the device are untouched.
- This applies to logout from the logout dialog, logout from the menu on the loading screen, and a forced logout when the homeserver invalidates the session.
- The purge finishes before the session is cleared. A purge failure does not block the logout.
- When the client is torn down, running uploads are aborted and the in-memory outbox is cleared.

## Not covered by the outbox

- Commands that only change the message, such as an emote or a notice, are sent as text messages and follow the text path above.
- Commands that perform an action run directly. They are not journaled and have no tray card.
- Poll creation is sent directly from its dialog. It is not journaled and has no tray card. It is still gated on connectivity.
