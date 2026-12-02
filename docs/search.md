# Search: the local message index and Recent Mentions

Dirac keeps a local full-text index of messages in encrypted rooms, because the homeserver cannot search them. Message search and the Recent Mentions menu read from this index. This document describes how both behave and lists the constraints that are easy to break.

## Storage

- The index is an SQLite database compiled to WebAssembly. It lives in the origin private file system and is opened by one dedicated worker, one database per account.
- When persistent storage cannot be opened, the worker falls back to an in-memory database and reports that persistence is unavailable. Recent Mentions then scans history instead of using the index.
- Full-text search uses FTS5 with the tokenizer `unicode61 remove_diacritics 2`.
- The schema version is 10. Opening a large existing index after a schema upgrade can take a long time. Search waits for it and the interface stays responsive.
- The upgrade runs in batches of 4,096 rows per transaction. It is idempotent, so it is safe to repeat after an interruption.
- The index is controlled by the `encryptedSearchIndex` setting, on by default. History backfill is enabled per room.
- The backend feeds it: what each sync brings for an encrypted room arrives decrypted on the `roomEvents` stream, including events that became readable late, and history is fetched page by page with `room.history`. Messages sent before this device existed are left out of the live feed, when both the event's timestamp and the device's creation time are known; history of a room picked for backfill is indexed in full.
- Text is normalized the same way when indexing and when querying (NFC, lower case), so full-text candidates agree with JavaScript's case matching.

## Search behavior

| Item | Value |
| --- | --- |
| Page size | 20 results (the worker accepts 1 to 100) |
| Candidate batch | 256 rows |
| Rare-term threshold | Fewer than 1,024 full-text matches |
| Empty chronological windows before falling back to postings | 4 |
| Count batch | 64 to 1,024 rows, tuned to about 8 ms per batch |
| Planner statistics refresh | After 10,000 newly indexed events, 2 s after indexing settles |

- Results first, counts later. A page fetches one row more than it shows to learn whether more exist. It never needs a total.
- Each word of the query is matched as a literal. All words must match.
- The exact count is a separate request. It starts after the first page has arrived, is on by default ("Show total count", remembered on the device), can be canceled, and is cached by the full filter key.
- A pending count shows "Counting results..." and never reads as zero. Submitting the same term again refreshes the results, then the count.
- A count is exact at the moment it completes, even while indexing continues. Rows changed during the count are journaled and reconciled before the number is returned.
- Page and new-search requests take priority over counts. A count yields before it starts and between batches.
- Chronological search uses stable cursors of timestamp and event ID.
- A rare or absent term is resolved from its full-text matches directly, so a broad date or sender filter never turns it into a history scan.
- A common term is resolved by scanning chronological windows per room, and per sender when a sender filter is set. After four windows that do not fill the page, the search falls back to walking the full-text postings.
- Ranked search uses one compact BM25 statement, ordered by score, then time, then event ID, with offset paging.
- Full message content and reaction summaries are loaded only for the rows of the returned page.

## Recent Mentions behavior

| Item | Value |
| --- | --- |
| Indexed page size | 20 mentions |
| Scan batch | 100 events, growing to at most 1,000 per indexed read and 1,500 per history page |
| Scan back-off | Batch halves after a page slower than 4 s |
| Matcher time slice | Yields after 8 ms of work |
| Cached scan progress | 32 entries, keyed by account, room and names |

- The source is chosen once per menu session. The index is used when the room is encrypted, indexing is enabled, persistent storage works and continuous backfill is on for the room. Otherwise the menu scans room history.
- With the index, the menu returns the newest verified mentions automatically. Older ones arrive through "Load more" or by scrolling near the end.
- The full-text index is only a source of candidates. The shared notification matcher decides every hit.
- The matcher works on the visible text: image alt text counts, block boundaries separate words, matching is whole-word and Unicode-aware, and reply fallbacks are excluded.
- An explicit mention is `m.mentions.user_ids`, or for content without `m.mentions`, a link to the user outside reply fallbacks and code. The user's own messages never count.
- Candidates come from two streams, explicit mentions and name text. They are merged and deduplicated with stable cursors of timestamp and event ID.
- Some names have no safe full-text token: names made only of symbols, and letters that JavaScript and the tokenizer classify differently. For these the menu scans the indexed events and runs the matcher on each, instead of silently dropping the name.
- Scan mode offers "Scan more" and "Scan until a new mention is found", and shows how many messages were scanned and how far back.
- Scan progress holds only event pointers and paging state, never message content. On reopening, the head is refreshed. Progress is discarded when anything inside the scanned range changed, or when the worker restarted.
- A history scan keeps one contiguous scanned range. If the live timeline was reset and a gap opened above the range, the gap is bridged before the scan goes deeper.
- An incomplete index is always stated. Reaching the oldest indexed event is labeled as such and never claims that all history was searched.
- Requests are canceled when the menu closes.
- Switching tabs inside the menu does not close it. The outer menu node stays mounted for the focus trap and only the tab content is replaced.
- The tab row must not shrink next to the virtualized list (`shrink="No"`).

## Gotchas

- The WebAssembly build of SQLite can choose a different query plan from a native build. For a term filtered by room it chose a room-index scan with a full-text probe per row. Tests that run only under Node miss this. Validate on the shipped WebAssembly and OPFS backend.
- Record the runtime `sqlite_version()`, not the package label. They can differ.
- `CROSS JOIN` fixes the join order; reversing an ordinary `JOIN` does not.
- Do not force full-text-first everywhere. For a common term the timestamp-first plan is faster by orders of magnitude.
- Refresh planner statistics with a bounded analysis at idle after substantial indexing, and never while a search job is running.
- SQL is synchronous inside the single worker. `Promise.all` does not run statements in parallel, and a statement cannot be canceled once started. Work must be split into chunks that yield.
- The ranked BM25 statement is one such uncancelable statement and can take seconds for a very common term. Deep ranked paging is a known cost.
- Do not assume a second worker can open the same OPFS database.
- Break timestamp ties with event IDs, not row IDs. Row IDs are not stable across rebuilds.
- Each stored event's search text must stay a superset of what the matcher reads, including alt text. Otherwise the index hides real mentions.
- The matcher runs in a worker, so it cannot use the browser's DOM parser. Its HTML parser must reproduce the browser's fragment parsing, including table repair, or the worker and the renderer disagree about the visible text.

## Automated test coverage

- The index suites use synthetic data in a desktop browser. They do not run in the Android webview.
