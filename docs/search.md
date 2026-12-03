# Search: the message index and Recent Mentions

The homeserver cannot search encrypted rooms, so each device keeps an index of their messages. The backend keeps it (crate `dirac-index`, driven from `backend/core/src/account/search`), the same way on the web, the desktop and Android. Message search and the Recent Mentions menu read from it through the `search.*` commands and the `searchIndex` stream. This document describes how it behaves and lists the constraints that are easy to break. `backend/README.md` ("Search index") has the measurements.

## Storage

- One SQLite database per account. Words go in an FTS5 table without content (`unicode61 remove_diacritics 2`); the text itself is kept once, in `messages`.
- Native hosts keep it in the account's store folder as `search.sqlite3`, in WAL mode, on its own thread. The folder and the file are readable by the user alone; SQLite gives its journals the file's mode.
- On the web, a dedicated worker of one tab per account holds it (the tab that has the Web Lock `dirac-index-<slot>`), in the origin's private file system at `.dirac-search/<slot>`. The account's shared worker reaches it through a port. When that tab closes, another tab takes the lock and starts a new worker, and what the old one left unanswered is asked again.
- Deleted text leaves the files in the request that deletes it: words are deleted with the stored text under FTS5 `secure-delete`, SQLite's `secure_delete` overwrites freed pages, and the write-ahead log is checkpointed and truncated after a deletion. A checkpoint that a reader keeps busy is tried 50 times; if it still cannot finish, the request fails, the index keeps a mark that its files hold deleted text, and the next write to the index, or its next opening, writes it out. What is to be deleted is written down before anything acts on it, and kept until the index has taken it ("Removals" below). Nothing is promised of what the file system or the browser's storage keeps of overwritten blocks.
- A login on a slot deletes whatever index the slot's last account left before it opens its own. Removing an account deletes its index, even where its worker never ran or failed to open it.
- The index of versions before the backend kept one (`.dirac-msg-index`) is deleted, not carried over. Its removal is tried again every 30 seconds while a tab of an older version holds it open.

## What goes in

- Nothing is written for an account until its choice to index or not is known. The app hands every account its stored choice (`search.setIndexing` with `onlyIfUnset`); an account that made its own keeps it. Until then, what the sync brings waits in the feed.
- What each sync brings of an encrypted room, and of a room picked for indexing. What was sent before this device existed is the room's history, and goes in only for a picked room, edits and reactions included. While the device's creation time is unknown, the start of the feed stands in, which leaves out more, never less.
- A picked room's history is fetched back to its start, a page at a time, taking turns with the other picked rooms. Stretches a limited sync skipped are fetched again, back to the newest event the index had before. History ends only where the homeserver gives no token, and a stretch ends only at the event it is to reach, never by time: in a federated room the times are not in the order of the room.
- Each page is asked once, with a 60 second deadline; a failure is tried again after 30 seconds, doubling up to an hour. A homeserver that limits the rate (429, `M_LIMIT_EXCEEDED`) holds the history requests of every room of every account signed in to it in this app until the wait it gave is over, or the back-off when it gave none or a shorter one. A page of a job that was called off since (the room was left, forgotten or un-picked, the index reset or switched off) is dropped in the same transaction.
- The newest event the index has of a picked room does not move while indexing is off, nor past a limited sync whose skipped stretch could not be recorded: what came meanwhile is fetched from there. A write the index could not take, as while it opens, has the picked rooms fetched again.
- Events this device cannot read yet wait for their keys, and are read again when keys arrive (a page of 200 at a time) and every five minutes. They wait 30 days at most, and at most 100,000 wait; beyond that the oldest go. This is checked when the index opens and every 1,000 requests to it, whatever keys arrive. A room whose events were let go, by these limits or because the account left it while they waited, is not shown as complete: the search settings say how many messages could not be read, and how to fetch them again: delete the room's index, then turn on its continuous backfetching again.
- Redactions are applied whether indexing is on or off, in every room with rows. A redaction sent from this device takes the message out when the homeserver accepts it; one sent from elsewhere, when a sync brings it. Edits and reactions count only within their room, and one to a redacted event is dropped. A sealed event is let go, or counted as tried again, only in its own room.

## Switching off, leaving, deleting

- Off stops all indexing and keeps what is indexed, as v1.9.3 did. Un-picking a room stops fetching its history and keeps what is in. The search settings list what is indexed while indexing is off, and it can be deleted room by room or all at once.
- A room the account leaves takes nothing more and is not searched; its picks and pending work go. That holds too for a departure that no sync brought and the comparison with the homeserver's list of joined rooms recorded; a room joined again takes messages again. Forgetting a room deletes what was indexed of it before the homeserver is asked ("Removals").
- Searches cover only rooms the account is in, whatever the caller asks for.

## Removals

- A redaction is a target: the ID of the event it removes. Targets are counted from the live feed as the sync's updates arrive, from the pages of history the index fetches, from the single events and notification pages the app reads, from Recent Mentions' look-ups, and from the check of results against the SDK's stores (below). A redaction this device sends, through the send queue or by the SDK directly (removing a reaction, deleting a message whose sending could not be stopped), counts from the moment it is sent: its room is withheld until the homeserver answers. An acceptance makes it a target, a refusal releases the room, and an answer that says neither keeps the room withheld until the send queue tries again, a sync brings the redaction, or ten minutes pass, after which it counts as accepted.
- Targets are kept in the account's state store on this device (`dirac.search.targets`, and one value for each target) from the moment they are counted until the index has applied them, after a restart too. One drainer applies them in order, and acknowledges them only once applied. A room with a target not yet applied is withheld from every read: search results, counts, suggestions, custom emoji, single messages and Recent Mentions. Until the targets kept were read, and the send queue told what it holds, no read is answered and search says the index is opening.
- A target is counted, and its room withheld, before it is written down: if the write fails, or the app stops in between, the room is withheld for this run only, and what is lost is counted again by the next check of a result against the SDK's stores.
- Past 100,000 targets, over all rooms, the room with the most has them replaced by one invalidation: everything the index has of the room goes in one transaction, a picked room is fetched again from its start, and the invalidation is applied once, by its place, even if asked again.
- Forgetting a room deletes it from the index, and writes its deleted text out of the files, before the homeserver is asked; the room is then closed to every writer, and the forget is recorded until the homeserver confirms it. One not confirmed is asked again at the next start, unless the account is in the room again, or invited to it: then the record goes and nothing more is deleted. Forgetting and joining the same room never run at once. Joining a room again reopens it with a new cut, so nothing read before comes in. Deleting a room in the search settings deletes its index at once and does not forget the room.
- Text received while indexing was off is never written, even if indexing is turned on before it reaches the index: each batch carries the choice it was received under.
- Every read is stamped with the index's session and its revision, which moves whenever what may be shown narrows: a target counted, a room left, forgotten, withheld or deleted, the index reset. A read whose rooms changed while it ran is made again, three times at most; then search says the index is busy. The page shows a reply, and keeps what it read (results, a count, an open filter menu, Recent Mentions cards), only while the index's state has the same session and no newer revision. A room released again does not move the revision: what was read is still true, and the room comes back with the next read.
- Each hit of a page is also looked up in the SDK's own event store, which keeps what the SDK applied of redactions: one it holds redacted is not shown, and is counted as a target. The store is read directly, without loading the rooms' event caches: one look-up per hit. On the build machine a page of 100 hits took 3 to 6 ms once the store was warm and about 115 ms cold; the app's pages are 20 hits. On the web each look-up is a read of IndexedDB, not measured.
- Through the whole read path (the stores told, the scope less the withheld rooms, the query, the check of each hit, the stamp), over 20,000 messages of which a third were edited and half had reactions, a page of 100 hits newest first took 9 ms, ranked 120 ms, a count 19 ms, reaction senders 9 ms and custom emoji 25 ms (medians of 11, a development build on the build machine, the hits not held by the SDK; `reads_through_the_gate_cost` in `backend/core`). A hit's custom emoji is named from that message's own reactions.
- The SDK cannot answer for events it does not hold: the history the index fetches for picked rooms comes from the homeserver directly, not through the SDK's event cache. A redaction of such a message that no sync delivered stays unknown until one does, as in v1.9.3.
- A redaction a sync brings is counted when the SDK's event cache hands it on, not in the SDK's own write of the sync: if the app stops between the two, or for a room sliding sync delivers as one the account is invited to (its timeline is dropped), it is not counted, and the message stays in the index until a check of a result catches it or the room is fetched again.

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

- On the web, a request waits 20 seconds at most for a tab to hand over a port; then search says the index is opening. Its answer has no deadline of its own: the tab that runs the worker judges whether the worker still works. It asks every 2 seconds; a worker that breaks, or says nothing for 10 seconds, is ended and another started, and what the old one left unanswered goes to the new one. A worker that said a request started (a large deletion, an upgrade) may stay silent for 2 minutes. A worker whose code has not loaded after 25 seconds stops answering, and is replaced as a busy one is, after 2 minutes. After the third worker in a row that was ended without answering a request to its end, search says the index failed, and the search settings can delete it and make it again. An index that cannot be read, or that a newer version wrote, is left as it is until the search settings delete it.
- On native hosts, a request to the index's thread may take 60 seconds; then it counts as failed, as a write that failed does: targets are kept and applied again, and the picked rooms are fetched again. A request its caller stopped waiting for is not run later. At most 256 requests wait for the thread; past them a request fails at once, the same way.
- Closing the index waits 5 seconds at most. Deleting the account's stores, the index's included, at the end of a session has 40 seconds in all, the browser's IndexedDB listing included. A shared worker that a newer build supersedes ends itself 60 seconds into a shutdown that does not finish, and its lock goes with it.
- A request asked again of a new worker may have been carried out by the old one. Writes and redactions have the same effect twice, and the reports of failed fetches and of sealed events tried again carry their time. A departure, forget or reset carried out twice moves its cut again, which leaves out only work begun before it. A deletion of the whole index waits for the worker however long it takes, and is asked again of the next one.
- The live feed takes the sync's updates from the moment it subscribes, before the index is open, so the SDK's buffer does not overflow while the index is busy. Up to 1,000 syncs wait whole. Of each sync past that, only the removals and the rooms' departures and joins are kept, gathered in one more entry in which repeats go and which keeps to 100,000 entries, and the picked rooms are fetched again; what other rooms had in those syncs is lost, as on a device that was off. A sync the SDK dropped before the feed read it, which the feed's draining from the start makes unlikely, is lost but for the picked rooms, which are fetched again.
- Syncs that queued go to the index together, up to 50 syncs or 1,000 events in one transaction, unless one of them leaves a room: on the web each transaction costs about as much as writing a hundred messages.

## Known limits

- Counts, and ranked searches, go over every match, on the same worker or thread that writes and deletes. A very common word in a large index makes them slow, and writes wait behind them.
- Ranked paging by offset can skip or repeat a hit when the index changes between pages.
- Unencrypted rooms are not offered for indexing; their search goes to the homeserver.
- A redaction sent from another device or client is applied only when a sync brings it, as in v1.9.3: until then the message can still be found here, unless the SDK already holds it redacted ("Removals").
- A redaction sent from this device withholds its room from the moment it is sent, and is taken out when the homeserver accepts it ("Removals").
- In room versions 1 and 2 event IDs are not derived from the event: a second event with the ID of one already indexed, in another room, is not indexed.
- A room the account left, or a target withheld, takes its results off the page at once; a room released or joined again comes back only with the next search.

## Gotchas

- The WebAssembly build of SQLite can choose a different query plan from a native build. Validate plans on the shipped WebAssembly and OPFS build, and record the runtime `sqlite_version()`, not the package label.
- `CROSS JOIN` fixes the join order; reversing an ordinary `JOIN` does not.
- A message's search text must stay a superset of what the mention matcher reads, alt text included. Otherwise the index hides real mentions.
- Only a dedicated worker may open the OPFS files, and only one at a time.

## Automated test coverage

- `cargo test -p dirac-index`: the store, from the schema to deletion on disk.
- `backend/core/tests/live.rs`: `the_search_index_keeps_what_the_rooms_say` and `a_new_device_recovers_the_encrypted_history` against a homeserver.
- Browser suites: `backend` (the web index in workers, takeover, lost answers, a broken worker), `bundles` (a newer build taking over from a stuck index), `search`, `search-encrypted`, `search-settings`, `recent-mentions`, `indexed-mentions`. They do not run in the Android webview.
