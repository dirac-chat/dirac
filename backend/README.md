# Backend

The Matrix side of Dirac: [matrix-rust-sdk](https://github.com/matrix-org/matrix-rust-sdk) behind a protocol that the UI talks to. The UI never imports an SDK. It opens streams, keeps a replica of what they carry, and changes things only through commands.

| Crate | What it is |
| --- | --- |
| `protocol` | The message envelope, every payload type, and the tables of commands and streams. Generates the TypeScript the UI imports. |
| `index` | The message search index: SQLite with full-text search, its schema, and how text becomes words. No SDK; the same code natively and in the browser. |
| `index-web` | The search index for the web host: `index` on SQLite compiled to WebAssembly, in the browser's private file system. A module of its own, loaded by a dedicated worker. |
| `core` | The backend itself: the account registry, and per account the SDK client, its sync and the handlers. No host dependencies; builds for native targets and for `wasm32`. |
| `host-web` | The web host: `core` compiled to WebAssembly, running in workers that every tab shares. One hub worker holds the account registry; each account has a worker of its own. |
| `host-tauri` | The host of the desktop and mobile apps: a Tauri plugin that runs `core` in the app's own process. A window talks to it with the commands `connect` (passing a channel that the backend's messages arrive on, in batches; the answer numbers the connection) and `send` (which names that number, so that messages from a page that has since reloaded go nowhere); media loads from its `dirac-media` scheme, and files are saved with `begin_download`, `download` and `save` (see "Saving files"). `src-tauri` registers it. |
| `host-server` | The Dirac server: `core` in a process of its own, which serves the web client and speaks the protocol to its tabs over a WebSocket. See "Server". |

Every account has a *slot*, a random name that is fixed before login. It names the account's stores and, on the web, its worker. The UI names accounts by MXID.

In the apps, the process that runs the backend holds an OS lock on `stores.lock` in its data directory before it opens or deletes any store there, and the backend does not start while another process holds it. Holding it, the backend builds the accounts' clients as the only users of their stores (the SDK's `exclusive_store_access`), which skips store reads that only another writer would need. That is sound only while every program that opens those stores takes the same lock first: no released build opens them without it, and anything added later that does, such as an Android service or a second process, must take it too. On the web the clients are built without the option.

## Commands

| Task | Command |
| --- | --- |
| Check both targets | `cargo check --workspace` and `cargo check -p dirac-core --target wasm32-unknown-unknown` |
| Unit tests | `cargo test --workspace` |
| Regenerate the UI's types | `cargo run -p dirac-protocol --bin gen_ts -- ../web/src/backend/protocol.gen.ts` |
| Build the package the web client loads | `npm run backend:web` in the repository root (add `-- --fast` while developing) |
| Format and lint | `cargo fmt` and `cargo clippy --workspace --all-targets` |

Run them in this directory. The app shell (`src-tauri`) builds `host-tauri` with the toolchain of the repository root, which must stay the same version as this one's. On Linux, `host-tauri` needs the GTK and WebKitGTK development packages that Tauri needs (`libgtk-3-dev`, `libwebkit2gtk-4.1-dev`, `libsoup-3.0-dev`).

The web package's module ships without the names of its functions, which would be nearly half of it. A panic in the browser still logs its message and where in the source it happened, but the stack trace shows `wasm-function[N]` in place of each name. A `--fast` build keeps the names. The function numbers are the same in a build of the same commit with names, so such a build can read a trace from the shipped module. The build fails when the shipped module is over 24 MiB, a little under the 25 MiB that Cloudflare Workers, where the web client is deployed, accepts for one file.

## Server

`host-server` builds `dirac-server`: the backend as a long-running service for one person, with the web client in browser tabs. It is always online, like an IRC bouncer: the accounts stay signed in and keep syncing with no tab open, and every tab, from any browser that has signed in to the server, is a connection to the same backend, as each window of the desktop app is. It serves:

- the built web client, with a `<meta name="dirac-host" content="server">` in its page, by which the client talks to the server instead of starting its WebAssembly backend, and a `<meta name="dirac-calls">` saying whether calls are allowed; no service worker is registered. Every answer carries, beside the web client's own Content Security Policy, the server's: pages, frames and workers load from and connect to the server only (and none but Element Call's frame, unless calls are off, uses WebRTC), so the browser contacts no other host but, by WebRTC, the call's media server; only with `DIRAC_SERVER_PROXY` and calls `direct` may Element Call's frame connect elsewhere, since its WebSocket cannot go through that proxy;
- unless calls are off, Element Call's page with a script of the server's first in it (`host-server/src/call-relay.js`), which sends the frame's requests elsewhere to `/_dirac/relay` and its WebSockets to `/_dirac/relay/socket`, which pass on a call's requests only (`host-server/src/relay.rs`). With calls `relay` it holds the frame's peer connections to the server's TURN relay (`host-server/src/turn.rs`), so that the call service and the SFU see the server's address only; with calls `direct` it leaves out STUN servers, so that no host but the SFU learns the device's address;
- `/_dirac/ws`: the protocol, one `Up` as JSON per text frame from the tab and a JSON array of `Down` per frame to it. A tab that loses the socket connects again, opens its streams anew and fails its unanswered commands as lost;
- `/_dirac/media/...`: media in the same address form as `dirac-media` in the apps (`host-tauri/src/media.rs`), and `?download=<name>` on a whole file streams it as an attachment, with the homeserver's length, each part sent once the next has come and the last once the file is complete and its hash matched, so that a damaged file reaches the browser as a failed download, never whole;
- `/_dirac/stage`: files the page stages for uploads, in parts;
- `/_dirac/signin`, `/_dirac/signout`, `/_dirac/session`: signing in to the server itself, and `/_dirac/health`, the only address that needs no session.

Only someone with the server's sign-in secret gets in. The secret (256 random bits) is written at first start to a file only its owner can read, and never logged; signing in sets an `HttpOnly`, `SameSite=Lax` session cookie (`__Host-` and `Secure` over HTTPS), of which the server stores only a hash. A sign-in has no time limit and survives restarts and updates: it ends only when that browser signs out or the secret is replaced. The cookie asks for 400 days, the most browsers keep one, and is renewed at least daily while the browser uses the server (an open tab asks every six hours), so only a browser left unused for longer than its own cap, a private window that is closed, or cleared cookies need the secret again. Five wrong tries from one address lock it out for a minute, doubling to an hour, and 30 in an hour lock everyone out. Every request that changes something, and every socket, must come from the server's own origin. Changing the secret signs every browser out; signing out closes that browser's sockets. Plain HTTP is served to this machine alone: anything else must come through a TLS proxy (or `DIRAC_SERVER_ALLOW_HTTP`), since browsers give pages over plain HTTP no calls, notifications or Web Crypto anyway.

Without a store key, whoever can read the data directory can read every account's messages, as on the desktop. With one (`DIRAC_SERVER_STORE_KEY_FILE`, made by `dirac-server new-store-key <file>`: 256 random bits as hexadecimal), the SDK's stores, the search indexes and the saved sessions are encrypted with keys derived from it: the SDK's own store encryption, SQLCipher for the index, and XChaCha20-Poly1305 for each saved value, bound to its name. The key file belongs outside the data directory, where a copy or backup of the data does not take it along; losing it loses the data, so keep a copy of it apart. The data directory records whether its data was made with a key, and which (`store-key.json`, a value derived from the key, never the key): a start without that key, with another, or with a key on data made without one is refused with a message saying which. Data is never encrypted afterwards: a server that is to use a key starts with an empty data directory (every account signs in again). Not encrypted: the server's own browser sessions (hashes only), files staged for an upload while it is in flight, and the backend's memory. The server marks its device with host `bouncer`; its accounts stay present while it runs, with a tab open or not (online for ten minutes after input in a tab, idle otherwise), and it reads nothing on its own.

| Variable | Default | |
| --- | --- | --- |
| `DIRAC_SERVER_LISTEN` | `127.0.0.1:8787` | Address and port, plain HTTP. |
| `DIRAC_SERVER_DATA` | `data` | The accounts' stores and the server's sessions. |
| `DIRAC_SERVER_WEB` | `web` | The built web client (`web/dist`). |
| `DIRAC_SERVER_SECRET_FILE` | `$DIRAC_SERVER_DATA/sign-in-secret` | Made at first start if missing; at least 16 characters if given. |
| `DIRAC_SERVER_ORIGIN` | from `Host` | The origin browsers use, such as `https://dirac.example.org`. |
| `DIRAC_SERVER_TRUSTED_PROXIES` | none | Peers whose `X-Forwarded-Proto` and `X-Forwarded-For` count: addresses, ranges such as `10.0.0.0/8`, or `private` for any private or loopback address. |
| `DIRAC_SERVER_ALLOW_HTTP` | off | Serves plain HTTP to other machines. |
| `DIRAC_SERVER_DEVICE_NAME` | `Dirac server` | The name new sessions give their device. |
| `DIRAC_SERVER_PROXY` | none | A proxy for the homeservers and the push gateway. |
| `DIRAC_SERVER_STORE_KEY_FILE` | none | The store key; without it nothing is encrypted. |
| `DIRAC_SERVER_CALLS` | `relay` | `relay`: a call's media goes through the server's relay, which browsers must reach on its UDP port (a call that cannot fails and says so); `direct`: it goes from the browser to the call's server, which sees the device's address; `off`: no calls. A call's requests and signaling go through the server in both. |
| `DIRAC_SERVER_TURN_LISTEN` | `0.0.0.0:3478` | Where the call relay listens (UDP), with calls `relay`. |
| `DIRAC_SERVER_TURN_HOST` | the page's host | The host browsers reach the call relay at. |
| `DIRAC_SERVER_TURN_RELAY_IP` | the default route's interface | The address the call relay names for itself to the SFU. |
| `DIRAC_SERVER_RELAY_PRIVATE` | off | Lets the call relays reach any loopback and private address, not only the account's own homeserver, its call services and their SFUs. |

How to run it, in Docker, with TLS and a store key: `host-server/README.md`. `host-server/Dockerfile` builds an image of the server and the web client from the repository root; `host-server/compose.yaml` runs it behind Caddy (`host-server/Caddyfile`), with a certificate of Caddy's own. `dirac-server health` asks the server its environment describes whether it is up, for a container's health check. The live tests (`cargo test -p dirac-host-server --test live`, with the variables of "Live tests") drive the server over its socket and HTTP; the `server` browser suite runs the web client against it.

## Search index

Each account keeps an index of the messages it can read, for searching encrypted rooms, which the homeserver cannot read, and the rooms the user picks. It is one SQLite database with an FTS5 table, in the account's stores: `search.sqlite3` in its data directory on native hosts, and on the web a pool of files of its own in the origin's private file system (`.dirac-search/<slot>`, through `sqlite-wasm-vfs`'s `sahpool`). SQLite opens such files only through handles that a dedicated worker may hold, and the backend runs in shared workers, so on the web the index is a module of its own (`index-web`): one tab, chosen by the Web Lock `dirac-index-<slot>`, runs it in a dedicated worker and hands the account's worker a port to it; when that tab closes, the next one takes the lock and the account's worker sends again what was not answered. Natively it runs on a thread of its own. Both get the same `dirac_index::model::Op`s. It is deleted with the account's stores, and has their protection: none of its own.

What goes in:

- Every message, sticker and poll of an encrypted room as a sync brings it, decrypted, with reactions, edits and redactions. What a new device's first syncs bring that was sent before the device existed is the room's history, not news, and goes in only for a picked room.
- The whole history of a room the user picks (`search.pickRoom`), fetched backwards page by page straight from the homeserver (never from the SDK's event cache), and the stretch a sync skipped (`limited`) in a picked room. Where it got to is written with each page, so a restart goes on from there. A failure is tried again after 30 s, doubling up to an hour, and shows in the room's state.
- An event that cannot be read yet is kept as it came and read again when a key of its session arrives, and every five minutes, so a key from the backup or a late share brings it in.

An edit counts only from the message's sender, the latest one wins in whichever order they arrive, and a redacted edit gives back what was said before. A redacted message goes with its reactions and edits. What is deleted (a redacted message and its edits, a forgotten room, a reset) leaves the files in the request that deletes it, or, if a reader keeps the log from being emptied, in the next one: the word index is told the message's words and removes them (FTS5's `secure-delete`), SQLite overwrites freed space (`secure_delete`), free pages are dropped and the write-ahead log is written back and emptied. Unencrypted rooms go in when picked; the UI does not offer them yet.

Words are whole words as SQLite's `unicode61` tokenizer finds them, without diacritics and case; text in Chinese, Japanese, Korean, Thai and other scripts written without spaces is cut into single characters, so a word there is found anywhere inside a longer run. A search asks for every word as a phrase. Pages are 100 results at most, newest, oldest or best first, with a cursor. A message's row ID follows its timestamp, and FTS5 lists a word's hits in row ID order, so a page newest or oldest first reads about one page of hits, whenever the history came in; a hit in a room that was not asked for costs one look in a narrow index of IDs and rooms. A count and a page best first read every hit of the words. There is no cap on the index's size beyond Matrix's 64 KiB per event; the measurements below give the cost of a message.

`index/examples/bench.rs` and `web/perf/search-index.browser.mjs` fill an index with the same synthetic rooms and time what the UI asks of it. On 2026-12-02, with 300,000 messages in one room and 30,000 in another, fed as history in pages of 100 (median of five runs; native and in headless Chromium on the same Linux machine):

| | Native | Web |
| --- | --- | --- |
| Filling, per message | 78 µs | 0.95 ms |
| Size on disk, per message (a body of about 200 characters) | 516 bytes | the same pages |
| Page of 20, a word in one message in a thousand | 0.3 ms | 2.9 ms |
| Page of 20, a word in every other message, newest or oldest first | 5.4 ms, 0.3 ms | 19.6 ms, 2.1 ms |
| The next page of it | 0.3 ms | 2.5 ms |
| Count of it (150,000) | 83 ms | 122 ms |
| Page of 20 of it, best first | 276 ms | 915 ms |
| Page of 20 by sender, or mentioning the user, no words | 0.1 ms | 2.5 ms |

The web host fills more slowly because each page is a transaction written through to the private file system; it does so in its own worker, at the pace the homeserver hands out history.

## Live tests

`core/tests/live.rs` drives the backend against a real homeserver the way the UI would. The tests do nothing unless both variables are set:

| Variable | Value |
| --- | --- |
| `DIRAC_TEST_HOMESERVER` | The homeserver's base URL. It must offer simplified sliding sync. |
| `DIRAC_TEST_ACCOUNTS` | A JSON array of `{"user": "...", "password": "..."}`, at least fifty-one accounts. |

Use a throwaway homeserver and accounts made for the purpose. Most tests create rooms and devices and never clean them up. The profile test uses the sixteenth account. The key export and identity reset test uses the seventeenth account. The backup restore test uses the eighteenth. The encrypted invite test uses the nineteenth and twentieth accounts. The unread count and restart fixtures each reserve a pair from accounts twenty-one through twenty-six. The presence tests reserve accounts twenty-seven through thirty-one and clean up after themselves. The encryption preparation test reserves accounts thirty-two through thirty-four. The pre-fetch tests reserve accounts thirty-five through thirty-nine. The gap tests reserve accounts forty through forty-five. The search index burst test reserves accounts forty-six and forty-seven. The tests of who shows as offline reserve accounts forty-eight through fifty-one. Other tests can change the backups and identities of shared accounts.

`core/tests/cost.rs` measures what the unread counts cost in a large account (a few hundred rooms, a message edited two hundred times, an inbox of a thousand unread messages) and fails only far past what the counts need. It makes thousands of requests and does not run by default: `cargo test -p dirac-core --test cost -- --ignored --nocapture`, with the same two variables.

The same two variables drive the browser suite `web/tests/backend.browser.mjs`, which runs the web host in real browsers; `web/tests/README.md` describes it.

## Files

The bytes of a file never travel in the protocol. The UI hands a file to the host, which gives it a name; a command such as `media.upload` then names the file with a `FileRef`, and the backend takes it from the host. A file is used once. On the web the tab posts the bytes to the account's worker. In the apps a file goes in `stage` calls, in parts read from disk one at a time, so a large file never sits in the window whole. A part is the raw body of the call (8 MiB), or on Android, where the webview sends every call as JSON, `{"base64": ...}` (2 MiB). The first call answers with the file's ID, each later one names it in a `Dirac-Stage-Id` header, and every call but the last carries `Dirac-Stage-More: 1`. A reload drops a file that was not finished. A native host can also be handed a file by path (`DirHost::put_path`), read when the command takes it.

## Media

The UI shows media by URL. On the web a service worker adds the account's token to requests for the homeserver's media endpoints. In the apps the backend serves media itself, from its media cache or the homeserver, under the `dirac-media` scheme (`dirac-media://localhost/...`, or `http://dirac-media.localhost/...` on Windows and Android); `host-tauri/src/media.rs` describes the addresses. It answers ranges, decrypts encrypted files given their `file` object, and only ever names pictures, sound and video by their type. Requests for a file that is already being fetched share that fetch; the last few bodies stay in memory, and the latest one too large for them is kept on its own, so that a long video's ranges do not download it again. Decrypted bodies carry `Cache-Control: no-store`, so that the webview never stores them on disk. A homeserver's refusal (any 4xx but 401, 403 and 429) is answered 404. On Android, where the webview copies every answer into one array on the Java heap, a request without `Range` for a body over 32 MiB is answered 413, with the size in `Dirac-Size` when known; the body is not fetched past that limit (nor at all when the homeserver states a larger length). The page asks for such a file in ranges (`fetchNative`), and only up to 64 MiB for a reader that needs it whole: a larger picture, PDF or text file shows "Too large to preview". The media scheme answers nothing for an account that is logged out.

## Saving files

In the apps the page never writes files: the window has no file system permission and opens no dialog. To save an attachment the page calls `begin_download` with its `dirac-media` address (whole files only) and the size its event gives, and gets a handle: 120 random bits, good for that page's connection and the account's current session only, and for one download and save. `download` with the handle fetches the file from the homeserver, never from a media cache (the SDK's cache knows a file by its MXC address alone, whatever key an event gives it), and writes it, decrypted and its hash checked, a part at a time into a file of the app's cache that only the user can read. The answer must be the whole file (200), as long as `Content-Length` says; the event's size, which the sending client writes and which is often wrong, only shows progress when the homeserver states no length; it has 60 s to start and may pause 60 s at most, but has no limit in all. Progress comes on a channel; the answer gives the size and, for pictures, sound and video, the type. `save` then puts that download, or a file this page staged (an exported key, a picture it shows), under a name the page suggests, cut to 240 bytes: where the user picks in the system's Save dialog, which the backend opens, or with `destination: "downloads"` in the download folder. There a download is linked into place, and anything else written through the handle that created the file, so nothing that exists is replaced and no link is followed ("report (2).pdf"). A file the user chose to replace is replaced only once the new one is complete, and keeps its access. A new file gets the access the user's umask gives, except staged bytes the page calls `secret` (a recovery key, exported keys), which only the user can read; the access is set through the handle the backend holds, never by opening the path again. A document picked on Android is written in place, and a failure is reported as leaving it incomplete. Android and macOS always open the dialog. `cancel_save` stops the handle's operation at any step, through the end of the save. A reload or the window's end drops the page's handles and staged files, the end of the account's session drops its downloads, and the cache is emptied when the app starts. `host-tauri/src/save.rs` describes it.

## Push

On a device that receives pushes (Android, through Firebase), the host hands the backend the device's push token (`push.setToken`, kept in the registry), and every account keeps one pusher with it on its homeserver: `format: event_id_only`, Dirac's gateway, and a random tag of the account's own on this install in its `data`, which is all that names the account in a push. Two accounts of one homeserver share the token, so the pusher is set with `append`. It is set at every start and login and whenever the token changes, and deleted with the token and at sign-out. Each account keeps a journal of the pushers it may have left on the homeserver, written before one is set and cleared once its deletion is confirmed, and checks the homeserver's own list for pushers of this install's token or its tag that are no longer its own. Requests about pushers are bounded and made once; the account tries again later, and a sign-out never waits for them. A homeserver's refusal shows in the account's `push` stream, as what was done, the HTTP status and the Matrix error code. Only a test build may name a gateway of its own, or an app ID other than the app's. Continuwuity resolves the gateway's host when the pusher is set and refuses one it cannot resolve, or one at a private address.

The host hands each push to `Backend::push`, which answers within its budget. A push is done with once what it produced is durable: a notification, or a clear, once a notifier subscribed to `notifications` with `acknowledges` acknowledged it (`notifications.ack`); a decision that nothing is to be shown at once. Otherwise it fails, and the host hands it over again later; an event told already and not acknowledged is then judged again as it is now and goes out again, however many went out since, and the notifier takes it as the same notification. Pushes are fetched at once, each on its own, so that a slow one holds up no other; an event's notification goes out after those of its room handed over before it and after any clear before it, and a clear after every push before it. While the account's sync runs, the push waits a moment for the sync to judge its event, and fetches the event itself when the sync does not (stalled, offline, or the event taken in silently by the first answer of a run). Otherwise the backend fetches the one event with the SDK's notification client in the same process, which takes the stopped sync's turn at fetching keys and runs that sync on the account's own client, and judges it by this device's rules, never the homeserver's push rules; a room this device does not know yet (joined on another device) is taken from what the notification client fetched. A message whose sender the timeline would warn about is told without what it says, with the warning (`shield`). An event whose key does not arrive in time is told without its content, at the level a message of the room has, and kept by its ID across restarts of the process until the account goes: once a key of the room arrives it is fetched again and told with what it says now, or, where it then does not notify (redacted, its sender ignored, the room left), taken down on `readElsewhere`. A push that says nothing is unread any more goes out on `readElsewhere` too, and no notification of an event sent before it goes out after.

A device the user is not at stays silent for what they read on another (`account/elsewhere.rs`). The homeserver pushes to every device at once, so a device that has an event to announce waits for the account's read of it, 1.5 seconds at most, and only where another device showed the user in that room in the last ten minutes: by a receipt or a message of the account's that this device did not write, or by its typing. Read by then, or typed beside, the event is not announced at all; nothing is posted and taken back. The syncs bring that to a device that runs (`announce`); one a push woke sees the account's receipts in the push's own small sync and waits with another that the homeserver answers as a receipt comes (`read_elsewhere_by`), then looks whether what it told before is read too (`tidy`). In any other room, or where nothing can be asked, nothing waits. Calls are not notifications and ring everywhere.

No notification says what a deleted message said: each goes out under the syncs' applied view, once neither the room's event cache nor any sync or fetch of the run holds the event, or the message an edit edits, redacted; a redaction any sync brings (the first of a run too) takes down what was told of its event, in this run or an earlier one (`readElsewhere` with the event). While the account does not sync, a pushed invitation is told as a notification of its own (`type` `m.room.member`, `content.membership` `invite`, with `roomName`). A process started without a window (`start_with_background(host, true)`) restores an account only when a push names it, a UI asks for it, or the app comes to the front.

## Changing the protocol

1. Change the types in `protocol/src`, and the tables in `protocol/src/table.rs` if a command or stream is added.
2. Regenerate the TypeScript and commit it with the change.
3. Bump `PROTOCOL_VERSION` when a UI built against the old version would break.

## The SDK

matrix-rust-sdk comes from our fork, [dirac-chat/matrix-rust-sdk](https://github.com/dirac-chat/matrix-rust-sdk), checked out in `sdk/` as a submodule on its `dirac` branch: a revision of upstream `main` with our own commits on top. `Cargo.toml` names its crates by path, so the web build, the backend's tests and the desktop and Android app all build the same SDK. After cloning, run `git submodule update --init`.

- To change the SDK, commit on `dirac` in `sdk/`, push the fork, and commit the new submodule revision here together with the change that needs it. Each source file our commits change says so in its first line.
- Upstream is merged into `dirac` deliberately, never as a matter of course, and every backend suite runs on every homeserver before the new revision is committed here.

`vendor/` holds published crates kept here with a change of ours, each under its own license and with its change listed at the top of its `CHANGELOG.md`: `dbus-secret-service`, for a constructor that bounds both its connection and its prompts (`host-tauri`'s store key on Linux).
