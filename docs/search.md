# Search: the message index and Recent Mentions

The homeserver cannot search encrypted rooms, so each device keeps an index of their messages. The backend keeps it (crate `dirac-index`, driven from `backend/core/src/account/search`), the same way on the web, the desktop and Android. Message search and the Recent Mentions menu read from it through the `search.*` commands and the `searchIndex` stream. This document describes how it behaves and lists the constraints that are easy to break. `backend/README.md` ("Search index") has the measurements.

## Storage

- One SQLite database per account. Words go in an FTS5 table without content (`unicode61 remove_diacritics 2`); the text itself is kept once, in `messages`.
- Native hosts keep it in the account's store folder as `search.sqlite3`, in WAL mode, on its own thread. The folder and the file are readable by the user alone; SQLite gives its journals the file's mode.
- On the web, a dedicated worker of one tab per account holds it (the tab that has the Web Lock `dirac-index-<slot>`), in the origin's private file system at `.dirac-search/<slot>`. The account's shared worker reaches it through a port. When that tab closes, another tab takes the lock and starts a new worker, and what the old one left unanswered is asked again.
- Deleted text leaves the files in the request that deletes it: words are deleted with the stored text under FTS5 `secure-delete`, SQLite's `secure_delete` overwrites freed pages, and the write-ahead log is checkpointed and truncated after a deletion. A checkpoint that a reader keeps busy is tried 50 times; if it still cannot finish, the request fails, the index keeps a mark that its files hold deleted text, and the next request writes it out. The backend keeps every deletion the index has not acknowledged, after a restart too, and asks again with the next sync or every 30 seconds. Nothing is promised of what the file system or the browser's storage keeps of overwritten blocks.
- A login on a slot deletes whatever index the slot's last account left before it opens its own. Removing an account deletes its index, even where its worker never ran or failed to open it.
- The index of versions before the backend kept one (`.dirac-msg-index`) is deleted, not carried over. Its removal is tried again every 30 seconds while a tab of an older version holds it open.

## What goes in

- Nothing is written for an account until its choice to index or not is known. The app hands every account its stored choice (`search.setIndexing` with `onlyIfUnset`); an account that made its own keeps it. Until then, what the sync brings waits in the feed.
- What each sync brings of an encrypted room, and of a room picked for indexing. What was sent before this device existed is the room's history, and goes in only for a picked room, edits and reactions included. While the device's creation time is unknown, the start of the feed stands in, which leaves out more, never less.
- A picked room's history is fetched back to its start, a page at a time, taking turns with the other picked rooms. Stretches a limited sync skipped are fetched again, back to the newest event the index had before. History ends only where the homeserver gives no token, and a stretch ends only at the event it is to reach, never by time: in a federated room the times are not in the order of the room.
- Each page is asked once, with a 60 second deadline; a failure is tried again after 30 seconds, doubling up to an hour. A homeserver that limits the rate (429, `M_LIMIT_EXCEEDED`) holds every room's history requests until the wait it gave is over, or the back-off when it gave none or a shorter one. A page of a job that was called off since (the room was left, forgotten or un-picked, the index reset or switched off) is dropped in the same transaction.
- Events this device cannot read yet wait for their keys, and are read again when keys arrive (a page of 200 at a time) and every five minutes. They wait 30 days at most, and at most 100,000 wait; beyond that the oldest go. This is checked when the index opens and every 1,000 requests to it, whatever keys arrive. A room whose events were let go is not shown as complete: the search settings say how many messages could not be read, and how to fetch them again: delete the room's index, then turn on its continuous backfetching again.
- Redactions are applied whether indexing is on or off, in every room with rows. A redaction sent from this device takes the message out when the homeserver accepts it; one sent from elsewhere, when a sync brings it. Edits and reactions count only within their room, and one to a redacted event is dropped. A sealed event is let go, or counted as tried again, only in its own room.

## Switching off, leaving, deleting

- Off stops all indexing and keeps what is indexed, as v1.9.3 did. Un-picking a room stops fetching its history and keeps what is in. The search settings list what is indexed while indexing is off, and it can be deleted room by room or all at once.
- A room the account leaves takes nothing more and is not searched; its picks and pending work go. That holds too for a departure that no sync brought and the comparison with the homeserver's list of joined rooms recorded; a room joined again takes messages again. Forgetting a room deletes what was indexed of it: that it is to go is written before the room is forgotten, so it goes even if the app stops in between.
- Searches cover only rooms the account is in, whatever the caller asks for.

## Search behavior

- Message IDs follow timestamps, so a word search reads one page of hits from the word index joined to a narrow index of `(id, room)`. Newest and oldest first page by cursor.
- Each word of the query is matched whole, in any case and accent. All words must match.
- The count is a separate request, after the first page.
- Ranked search scores the matches, then reads the page; it pages by offset.
- The results of each account are cached under the account in the app's one query cache, and dropped when the account is removed.

## Recent Mentions behavior

- An encrypted room picked for indexing has its mentions read from the index: one search for mentions of the account (`m.mentions` or its ID) and one per name, a page at a time. The shared notification matcher checks every hit, and the account's own messages never count. While the room's history is still being fetched, the menu says the results may be incomplete.
- Any other room is scanned live, as before: "Scan more" and "Scan until a new mention is found", one contiguous scanned range, a gap above it bridged first.
- The source is chosen once per menu session, once the index's state is known.

## Bounds and the web worker

- On the web, a request waits 20 seconds at most for a tab to hand over a port; then search says the index is opening. Its answer has no deadline of its own: the tab that runs the worker judges whether the worker still works. It asks every 2 seconds; a worker that breaks, or says nothing for 10 seconds, is ended and another started, and what the old one left unanswered goes to the new one. A worker that said a request started (a large deletion, an upgrade) may stay silent for 2 minutes. After the third worker in a row that was ended without opening the index, search says the index failed, and the search settings can delete it and make it again. An index that cannot be read, or that a newer version wrote, is left as it is until the search settings delete it.
- On native hosts, a request to the index's thread may take 60 seconds; then it counts as failed, as a write that failed does: removals are kept and asked again, and the picked rooms are fetched again. The request itself stays queued on the thread and runs when the thread gets to it.
- Closing the index waits 5 seconds at most. Deleting the account's stores, the index's included, at the end of a session has 40 seconds in all, the browser's IndexedDB listing included. A shared worker that a newer build supersedes ends itself 60 seconds into a shutdown that does not finish, and its lock goes with it.
- Requests asked again of a new worker are safe to apply twice: writes are idempotent, and the reports of failed fetches and of sealed events tried again carry their time.
- The live feed takes the sync's updates from the moment it subscribes, before the index is open, so the SDK's buffer does not overflow while the index is busy. Up to 1,000 syncs wait whole. Of each sync past that, only what removes text (redactions, rooms left) is kept, gathered in one more entry of at most 100,000 removals, and the picked rooms are fetched again; what other rooms had in those syncs is lost, as on a device that was off. A sync the SDK dropped before the feed read it, which the feed's draining from the start makes unlikely, is lost but for the picked rooms, which are fetched again.
- Syncs that queued go to the index together, up to 50 syncs or 1,000 events in one transaction, unless one of them leaves a room: on the web each transaction costs about as much as writing a hundred messages.

## Known limits

- Counts, and ranked searches, go over every match, on the same worker or thread that writes and deletes. A very common word in a large index makes them slow, and writes wait behind them.
- Ranked paging by offset can skip or repeat a hit when the index changes between pages.
- Unencrypted rooms are not offered for indexing; their search goes to the homeserver.
- A redaction sent from another device or client is applied only when a sync brings it, as in v1.9.3: until then the message can still be found here.
- Search results, and Recent Mentions cards, are checked against the rooms the account is in when they are read; a room left after that shows until the next search.

## Gotchas

- The WebAssembly build of SQLite can choose a different query plan from a native build. Validate plans on the shipped WebAssembly and OPFS build, and record the runtime `sqlite_version()`, not the package label.
- `CROSS JOIN` fixes the join order; reversing an ordinary `JOIN` does not.
- A message's search text must stay a superset of what the mention matcher reads, alt text included. Otherwise the index hides real mentions.
- Only a dedicated worker may open the OPFS files, and only one at a time.

## Automated test coverage

- `cargo test -p dirac-index`: the store, from the schema to deletion on disk.
- `backend/core/tests/live.rs`: `the_search_index_keeps_what_the_rooms_say` and `a_new_device_recovers_the_encrypted_history` against a homeserver.
- Browser suites: `backend` (the web index in workers, takeover, lost answers, a broken worker), `bundles` (a newer build taking over from a stuck index), `search`, `search-encrypted`, `search-settings`, `recent-mentions`, `indexed-mentions`. They do not run in the Android webview.
