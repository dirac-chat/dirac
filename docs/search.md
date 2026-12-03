# Search: the message index and Recent Mentions

The homeserver cannot search encrypted rooms, so each device keeps an index of their messages. The backend keeps it (crate `dirac-index`, driven from `backend/core/src/account/search`), the same way on the web, the desktop and Android. Message search and the Recent Mentions menu read from it through the `search.*` commands and the `searchIndex` stream. This document describes how it behaves and lists the constraints that are easy to break. `backend/README.md` ("Search index") has the measurements.

## Storage

- One SQLite database per account. Words go in an FTS5 table without content (`unicode61 remove_diacritics 2`); the text itself is kept once, in `messages`.
- Native hosts keep it in the account's store folder as `search.sqlite3`, in WAL mode, on its own thread. The folder and the file are readable by the user alone; SQLite gives its journals the file's mode.
- On the web, a dedicated worker of one tab per account holds it (the tab that has the Web Lock `dirac-index-<slot>`), in the origin's private file system at `.dirac-search/<slot>`. The account's shared worker reaches it through a port. When that tab closes, another tab takes the lock and starts a new worker, and what the old one left unanswered is asked again.
- Deleted text leaves the files at once: words are deleted with the stored text under FTS5 `secure-delete`, SQLite's `secure_delete` overwrites freed pages, and the write-ahead log is checkpointed and truncated after a deletion.
- A login on a slot deletes whatever index the slot's last account left before it opens its own. Removing an account deletes its index, even where its worker never ran or failed to open it.
- The index of versions before the backend kept one (`.dirac-msg-index`) is deleted, not carried over. Its removal is tried again every 30 seconds while a tab of an older version holds it open.

## What goes in

- Nothing is written for an account until its choice to index or not is known. The app hands every account its stored choice (`search.setIndexing` with `onlyIfUnset`); an account that made its own keeps it. Until then, what the sync brings waits in the feed.
- What each sync brings of an encrypted room, and of a room picked for indexing. What was sent before this device existed is the room's history, and goes in only for a picked room, edits and reactions included. While the device's creation time is unknown, the start of the feed stands in, which leaves out more, never less.
- A picked room's history is fetched back to its start, a page at a time, taking turns with the other picked rooms. Stretches a limited sync skipped are fetched again, back to the newest event the index had before. History ends only where the homeserver gives no token, and a stretch ends only at the event it is to reach, never by time: in a federated room the times are not in the order of the room.
- Each page is asked once, with a 60 second deadline; a failure is tried again after 30 seconds, doubling up to an hour. A page of a job that was called off since (the room was left, forgotten or un-picked, the index reset or switched off) is dropped in the same transaction.
- Events this device cannot read yet wait for their keys, and are read again when keys arrive (a page of 200 at a time) and every five minutes. They wait 30 days at most, and at most 100,000 wait; beyond that the oldest go.
- Redactions are applied whether indexing is on or off, in every room with rows. Edits and reactions count only within their room, and one to a redacted event is dropped.

## Switching off, leaving, deleting

- Off stops all indexing and keeps what is indexed, as v1.9.3 did. Un-picking a room stops fetching its history and keeps what is in. The search settings list what is indexed while indexing is off, and it can be deleted room by room or all at once.
- A room the account leaves takes nothing more and is not searched; its picks and pending work go. Forgetting a room deletes what was indexed of it.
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

- Every request to the web index worker has a deadline: 20 seconds for a tab to hand over a port, 60 seconds for an answer. The tab asks its worker every 5 seconds whether it still answers; one that breaks, or says nothing for 60 seconds, is ended and the lock asked for again.
- Closing the index waits 5 seconds at most. A shared worker that a newer build supersedes ends itself 60 seconds into a shutdown that does not finish, and its lock goes with it.
- Requests asked again of a new worker are safe to apply twice: writes are idempotent, and the reports of failed fetches and of sealed events tried again carry their time.
- The live feed takes the sync's updates as they come, so the SDK's buffer never overflows while the index is busy. At most 1,000 syncs wait; beyond that the picked rooms are fetched again, and what other rooms had in the syncs that did not fit is lost, as on a device that was off.

## Known limits

- Counts, and ranked searches, go over every match, on the same worker or thread that writes and deletes. A very common word in a large index makes them slow, and writes wait behind them.
- Ranked paging by offset can skip or repeat a hit when the index changes between pages.
- Unencrypted rooms are not offered for indexing; their search goes to the homeserver.

## Gotchas

- The WebAssembly build of SQLite can choose a different query plan from a native build. Validate plans on the shipped WebAssembly and OPFS build, and record the runtime `sqlite_version()`, not the package label.
- `CROSS JOIN` fixes the join order; reversing an ordinary `JOIN` does not.
- A message's search text must stay a superset of what the mention matcher reads, alt text included. Otherwise the index hides real mentions.
- Only a dedicated worker may open the OPFS files, and only one at a time.

## Automated test coverage

- `cargo test -p dirac-index`: the store, from the schema to deletion on disk.
- `backend/core/tests/live.rs`: `the_search_index_keeps_what_the_rooms_say` and `a_new_device_recovers_the_encrypted_history` against a homeserver.
- Browser suites: `backend` (the web index in workers, takeover, lost answers, a broken worker), `bundles` (a newer build taking over from a stuck index), `search`, `search-encrypted`, `search-settings`, `recent-mentions`, `indexed-mentions`. They do not run in the Android webview.
