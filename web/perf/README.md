# Performance tooling

Two things live here:

- the tooling in this directory: a scenario runner, a seeder for synthetic rooms, an analyzer for the results, and benchmarks for the search index
- the in-app performance probe in [`../src/app/perf/`](../src/app/perf/), which records the measurements the runner collects and can also be switched on in a normal session

The tooling in this directory does not run in CI; only the probe's unit test does, as part of `npm test`. All commands run from `web/`.

## In-app probe

The probe is off by default. When it is off it installs nothing, records nothing and writes nothing.

### Switching it on and off

Open the app once with `perf=1` in the URL, for example `https://app.dirac.chat/?perf=1`. This sets `localStorage.dirac_perf` to `"1"`, and the probe stays on in that browser until the flag is removed. Setting the key by hand and reloading has the same effect.

To switch it off and remove what it stored, run this in the browser console and reload:

```js
__diracPerf.clear();
localStorage.removeItem('dirac_perf');
localStorage.removeItem('dirac_perf_salt');
```

Logging out of the last signed-in account clears `localStorage`, which also removes the flag, the log and the salt. Logging out of one account while another stays signed in keeps them.

### What it records

Records go into a ring buffer of 6000 entries; the oldest are dropped first.

| Kind | Recorded when | Contents |
| --- | --- | --- |
| `loaf` | a long animation frame lasts 50 ms or longer | duration, blocking duration, and up to four scripts as `file#function:ms`, plus `render:ms` and `layout:ms` |
| `longtask` | a long task occurs, in browsers without long animation frames | duration |
| `event` | an input event takes 48 ms or longer to its next paint | event type, duration, and `delay`, `proc` and `present` in ms |
| `measure` | a named measure ends (see below) | name and duration |
| `commit` | a React commit of the room timeline takes 4 ms or longer | `RoomTimeline:<phase>` and duration |
| `heap` | every 30 s, where the browser exposes heap size | used JS heap in bytes |
| `session` | the page loads | load time as `epoch:<ms>` and `salted:1` or `salted:0` |

`commit` records need React's profiling hooks, so they appear on the dev server and in the profiling build, not in a normal production build.

Every record has `t` (ms since navigation start, restarting at each reload), `kind`, `dur`, and a context `ctx`:

| Field | Meaning |
| --- | --- |
| `room` | salted hash of the selected room's ID |
| `enc`, `direct` | whether that room is encrypted, and whether it is a direct chat |
| `sync` | sync state |
| `indexer` | search indexer state: `idle` or `backfill` |
| `outbox` | number of entries in the outbox |
| `window` | number of items in the rendered timeline window; not set at present (see below) |
| `focus` | `composer`, `timeline` or `other` |
| `visible` | whether the tab is visible |

Named measures:

| Measure | From | To |
| --- | --- | --- |
| `room-switch` | the route changes to a room | the first paint with timeline items |
| `room-switch:grown` | the first commit with timeline items | the paint after the first 30-item window has grown to 80 items |
| `send:echo-paint` | a message is submitted in the composer | its local echo is painted |
| `send:sent` | the local echo appears | the server confirms the message |

None of these measures is recorded at present, and `window` is not set. The marks of the room switch went with the timeline when the room view moved onto the backend, and the send measures wait for local echoes of the matrix-js-sdk client, which no longer sends messages. The definitions stay for when they are wired up again.

A measure that ends in a hidden tab, where no frame is painted within 500 ms, gets the suffix `:nopaint`. A start mark is used once. A mark older than 60 s is dropped without recording anything, so a suspended tab cannot produce a false duration. `send:sent` allows 15 minutes, because a message can wait in the outbox while offline.

### Persistence

While the flag is on, the buffer is saved to `localStorage.dirac_perf_log` so that a capture survives reloads. It is written when the page is hidden or unloaded, and every 30 s at idle if new records exist. On the next load the log is restored, capped at the 6000 newest records, and a `session` record marks the reload. If the write exceeds the storage quota, the newest half is tried once.

### Console API

With the flag on, `window.__diracPerf` offers:

| Call | Result |
| --- | --- |
| `summary()` | counts and totals: long frames by attribution, by indexer state and by room, and p50, p90 and max of each measure |
| `dump()` | JSON string with `salted`, `generatedAt` and all records |
| `records()` | the live record array |
| `persisted()` | number of records restored from storage at load |
| `flush()` | write the buffer to storage now |
| `clear()` | empty the buffer and remove the stored log |
| `context()` | the current context |
| `mark(name)`, `measure(name, startMark)` | record a custom measure |
| `save(label)` | dev and preview servers only: write the dump with its summary to `perf/dumps/` |
| `enableBackfetch(roomId, enabled)` | test hook: switch search index backfill for a room on or off |

### Privacy

- Records hold timings, counts, flags and script attribution. No code path in the probe reads message content, sender IDs, display names or media.
- Room IDs are stored as a salted FNV-1a hash. The salt is random per browser and is kept in `localStorage.dirac_perf_salt`, so hashes stay comparable across reloads. The hash is not cryptographic.
- Every record is projected onto the declared fields when it is written to storage and again when it is read back. Unknown fields and values of an unexpected type are dropped, and `name` and each `attr` string are capped at 120 characters.
- Script attribution is reduced before it is recorded. A script URL keeps only its file name, without host, path, query or fragment; other URLs keep only their scheme. Attribute values, element IDs and class names in handler descriptions are dropped. Matrix IDs, IP addresses and long opaque tokens become `<id>`.
- The `session` record holds the wall-clock time of the page load.
- Nothing leaves the browser. The data stays in memory and in `localStorage` until you copy a dump yourself. `save()` works only against a local dev or preview server.
- `localStorage.dirac_perf_raw_ids = "1"` stores real room IDs in place of hashes. It is meant for synthetic accounts only. With it set, nothing is persisted or restored, and dumps report `salted: false`.

`../src/app/perf/perf.test.ts` checks these properties. Run it with `npx tsx --test src/app/perf/perf.test.ts`.

## Profiling build

```sh
npx vite build --mode profiling
npx vite preview --port 4173
```

This is a production build with React's profiling bundle and without minification, so `commit` records work at production speed and function names stay readable. It replaces the contents of `dist/`.

## Scenario runner

`run.mjs` drives the app in a Chromium-based browser with the probe on, runs a scenario, and saves the probe dump to `perf/dumps/`, which git ignores. It needs a dev or preview server, a test homeserver with seeded rooms (next section), and hash routing, which `config.json` enables by default.

```sh
PERF_SESSIONS=~/.dirac-perf/sessions.json PERF_HS=https://matrix.example.org \
  node perf/run.mjs switch --session client --url http://localhost:8080
```

| Scenario | What it does | Options (defaults) |
| --- | --- | --- |
| `boot` | starts the client and waits 15 s | |
| `switch` | switches between rooms | `--rooms dm-peer1,group-7,dm-peer2-media,dm-peer3-small`, `--times 10` |
| `send` | types and sends messages | `--room dm-peer1`, `--count 10`, `--typedelay 15` |
| `type` | types into the composer, then clears it | `--room dm-peer1`, `--chars 200` |
| `scroll` | scrolls the timeline up and back down | `--room dm-peer2-media`, `--steps 30` |
| `gallery` | opens timeline images in the image viewer | `--room group-media-heavy`, `--times 4` |
| `hover` | moves the pointer over every visible message row | `--room group-7`, `--passes 3` |
| `backfill` | switches on search index backfill, then idles | `--rooms dm-peer1,group-7`, `--seconds 180` |
| `idle` | sits in a room with the composer focused | `--room dm-peer1`, `--seconds 300` |
| `all` | runs `switch`, `send`, `type` and `scroll`; the default | |

General options:

| Option | Meaning |
| --- | --- |
| `--url <origin>` | where the app is served; default `http://localhost:8080` |
| `--session <key>` | the `sessions.json` entry whose browser profile the run uses (default `client`); see the note on signing in below |
| `--label <name>` | label in the output file names; default is the command name |
| `--cpuprofile` | also record a CPU profile (`.cpuprofile`) |
| `--trace` | also record a browser timeline trace (`.trace.json`) |
| `--headed` | show the browser window |
| `--fullcache` | fill the local message cache with 5000 synthetic entries before the run |
| `--emptycache` | clear the local message cache before the run |

Environment variables:

| Variable | Meaning |
| --- | --- |
| `PERF_SESSIONS` | path of `sessions.json`; default `~/.dirac-perf/sessions.json` |
| `PERF_HS` | base URL of the test homeserver; set it, the default is a placeholder |
| `PERF_BROWSER_CHANNEL` | Playwright browser channel; default `msedge` |

The runner reads room IDs from `perf-rooms.json` beside `sessions.json` and keeps one browser profile per session in a `profile-<session>` directory there, so the client's sync and encryption stores survive between runs. On the first run it signs the browser in by writing the session into `localStorage`, as the client did before its sessions moved into the backend: against the current client this sign-in does nothing, and the runner needs a profile that is already signed in. `--fullcache` and `--emptycache` act on a message cache the current client no longer reads. It sets `dirac_perf_raw_ids`, so its dumps contain real room IDs of the synthetic account. Each scenario ends with a dump named `<timestamp>-<label>-<scenario>.json` and a printed summary. The run ends with a tally of console output.

## Seeder

`seed.mjs` creates synthetic rooms on a test homeserver and fills them with generated text and images. It never logs message text.

`sessions.json` maps a key to the session of one device. Create the accounts and devices on the test homeserver first.

```json
{
  "seed": { "userId": "@perf:example.org", "deviceId": "SEED", "accessToken": "..." },
  "client": { "userId": "@perf:example.org", "deviceId": "CLIENT", "accessToken": "..." },
  "perf-peer-1/dev-a": { "userId": "@perf-peer-1:example.org", "deviceId": "PEER1A", "accessToken": "..." }
}
```

The seeder expects these keys: `seed`, the account that owns the rooms; `perf-peer-1/dev-a` to `perf-peer-6/dev-a`; and `perf-peer-1/dev-b`, a second device of the first peer. The browser uses a further device of the owner account, under any key (`client` above). Start that device once before seeding, for example with `node perf/run.mjs boot --session client`. The seeded rooms are encrypted, and a device that has not uploaded its keys cannot decrypt messages sent before it did.

```sh
export PERF_SESSIONS=~/.dirac-perf/sessions.json PERF_HS=https://matrix.example.org
node perf/seed.mjs seed
node perf/seed.mjs activity --room dm-peer1 --interval 8
node perf/seed.mjs burst --room group-7 --count 50
node perf/seed.mjs status
```

| Command | What it does | Options (defaults) |
| --- | --- | --- |
| `seed` | creates and fills the rooms below; rooms already filled are skipped | `--only <room key>` |
| `activity` | members of the room type, send a message and send a read receipt at an interval | `--room dm-peer1`, `--interval 8`, `--duration 600` (seconds) |
| `burst` | sends many events quickly | `--room group-7`, `--count 50`, `--images` to use the room's own image share |
| `many-rooms` | creates many small encrypted rooms, to make room list costs measurable | `--count 60` |
| `status` | lists the known rooms and their member counts | |

`PERF_SESSIONS` is required. `PERF_HS` is the base URL of the test homeserver. Room IDs are written to `perf-rooms.json` beside `sessions.json`.

| Room key | Type | Events | Image share |
| --- | --- | --- | --- |
| `dm-peer1` | encrypted direct chat | 3000 | 2% |
| `dm-peer2-media` | encrypted direct chat | 600 | 25% |
| `dm-peer3-small` | encrypted direct chat | 150 | 3% |
| `group-7` | encrypted group, 7 members | 3000 | 3% |
| `group-small` | encrypted group, 4 members | 400 | 3% |
| `group-media-heavy` | encrypted group, 4 members | 400 | 50%, large images |
| `control-plain` | unencrypted group, 7 members | 3000 | 3% |

To measure against a large federated room as well, add its alias to `PUBLIC_ROOMS` in `seed.mjs`; the list is empty by default, and a failed join is logged and ignored.

## Analyzer

`analyze.mjs` summarizes the files in `perf/dumps/`.

| Command | Output |
| --- | --- |
| `node perf/analyze.mjs dump <file.json> [--frames 12]` | measures, commits, slow input events, long frames by attribution and by context, and the worst frames |
| `node perf/analyze.mjs cpu <file.cpuprofile> [--top 25] [--filter <regex>]` | self time and inclusive time by function |
| `node perf/analyze.mjs trace <file.trace.json> [--top 25] [--longest 10]` | main-thread time by event name, the longest events, and image decode and raster work on other threads |
| `node perf/analyze.mjs latest [label]` | the three reports above for the newest files whose name contains the label |
| `node perf/analyze.mjs compare <a.json> <b.json>` | long frames and measure percentiles of two dumps side by side |

## Search index benchmarks

These measure the SQLite message index on synthetic rows. They never open an application database and need no homeserver.

| Command | What it measures |
| --- | --- |
| `node perf/fts-benchmark.browser.mjs` | query plans and timings of count and page queries, then the search engine the app uses: pages, pages during a running count, counts, ranked search and date-limited counts |
| `node perf/mentions-benchmark.browser.mjs` | paging through indexed mentions for common, rare, absent and Unicode names, and the scan fallback |
| `npx tsx perf/fts-benchmark.node.ts` | the query-plan part against the SQLite built into Node.js, in memory |

The two browser benchmarks need a dev server, by default on port 8083 (`npx vite --host 127.0.0.1 --port 8083 --strictPort`). Each runs in a worker on the SQLite WebAssembly build the app ships, once with an in-memory database and once on OPFS storage, each in a fresh browser context. They use the `msedge` browser channel. Output is one JSON object per line.

| Variable | Meaning |
| --- | --- |
| `FTS_BENCH_URL` | origin of the dev server; default `http://127.0.0.1:8083` |
| `FTS_BENCH_SIZE` | number of rows in the main synthetic room; default 300000 |
| `FTS_BENCH_CURRENT=true` | `fts-benchmark.browser.mjs`: skip the query-plan comparison and measure only the app's search engine |
| `MENTIONS_BENCH_MIGRATION=true` | `mentions-benchmark.browser.mjs`: time the upgrade of an existing index's mention search text, and a repeated run of it, in place of the paging benchmark |

Query plans can differ between the WebAssembly build and native SQLite, so a result from the Node.js benchmark does not replace a browser run.

## SDK console logging

Console output from matrix-js-sdk, which the parts of the client not yet moved to the backend still load, costs main-thread time, so the app limits it: `warn` and above in production builds, `info` and above on the dev server. `localStorage.dirac_log_level` overrides the level with `trace`, `debug`, `info`, `warn`, `error` or `silent`. Reload to apply it. Logging out of the last signed-in account removes the override.
