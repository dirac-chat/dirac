# Backend

The Matrix side of Dirac: [matrix-rust-sdk](https://github.com/matrix-org/matrix-rust-sdk) behind a protocol that the UI talks to. The UI never imports an SDK. It opens streams, keeps a replica of what they carry, and changes things only through commands.

| Crate | What it is |
| --- | --- |
| `protocol` | The message envelope, every payload type, and the tables of commands and streams. Generates the TypeScript the UI imports. |
| `core` | The backend itself: the account registry, and per account the SDK client, its sync and the handlers. No host dependencies; builds for native targets and for `wasm32`. |
| `host-web` | The web host: `core` compiled to WebAssembly, running in workers that every tab shares. One hub worker holds the account registry; each account has a worker of its own. |
| `host-tauri` | The host of the desktop and mobile apps: a Tauri plugin that runs `core` in the app's own process. A window talks to it with the commands `connect` (passing a channel that the backend's messages arrive on, in batches; the answer numbers the connection) and `send` (which names that number, so that messages from a page that has since reloaded go nowhere); media loads from its `dirac-media` scheme, and files are saved with `begin_download`, `download` and `save` (see "Saving files"). `src-tauri` registers it. |

Every account has a *slot*, a random name that is fixed before login. It names the account's stores and, on the web, its worker. The UI names accounts by MXID.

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

## Live tests

`core/tests/live.rs` drives the backend against a real homeserver the way the UI would. The tests do nothing unless both variables are set:

| Variable | Value |
| --- | --- |
| `DIRAC_TEST_HOMESERVER` | The homeserver's base URL. It must offer simplified sliding sync. |
| `DIRAC_TEST_ACCOUNTS` | A JSON array of `{"user": "...", "password": "..."}`, at least fifteen accounts. |

Use a throwaway homeserver and accounts made for the purpose. Most tests create rooms and devices and never clean them up; the presence tests use the last five accounts alone and clean up after themselves.

`core/tests/cost.rs` measures what the unread counts cost in a large account (a few hundred rooms, a message edited two hundred times, an inbox of a thousand unread messages) and fails only far past what the counts need. It makes thousands of requests and does not run by default: `cargo test -p dirac-core --test cost -- --ignored --nocapture`, with the same two variables.

The same two variables drive the browser suite `web/tests/backend.browser.mjs`, which runs the web host in real browsers; `web/tests/README.md` describes it.

## Files

The bytes of a file never travel in the protocol. The UI hands a file to the host, which gives it a name; a command such as `media.upload` then names the file with a `FileRef`, and the backend takes it from the host. A file is used once. On the web the tab posts the bytes to the account's worker. In the apps a file goes in `stage` calls, in parts read from disk one at a time, so a large file never sits in the window whole. A part is the raw body of the call (8 MiB), or on Android, where the webview sends every call as JSON, `{"base64": ...}` (2 MiB). The first call answers with the file's ID, each later one names it in a `Dirac-Stage-Id` header, and every call but the last carries `Dirac-Stage-More: 1`. A reload drops a file that was not finished. A native host can also be handed a file by path (`DirHost::put_path`), read when the command takes it.

## Media

The UI shows media by URL. On the web a service worker adds the account's token to requests for the homeserver's media endpoints. In the apps the backend serves media itself, from its media cache or the homeserver, under the `dirac-media` scheme (`dirac-media://localhost/...`, or `http://dirac-media.localhost/...` on Windows and Android); `host-tauri/src/media.rs` describes the addresses. It answers ranges, decrypts encrypted files given their `file` object, and only ever names pictures, sound and video by their type. Requests for a file that is already being fetched share that fetch; the last few bodies stay in memory, and the latest one too large for them is kept on its own, so that a long video's ranges do not download it again. Decrypted bodies carry `Cache-Control: no-store`, so that the webview never stores them on disk. A homeserver's refusal (any 4xx but 401, 403 and 429) is answered 404. On Android, where the webview copies every answer into one array on the Java heap, a request without `Range` for a body over 32 MiB is answered 413, with the size in `Dirac-Size` when known; the body is not fetched past that limit (nor at all when the homeserver states a larger length). The page asks for such a file in ranges (`fetchNative`), and only up to 64 MiB for a reader that needs it whole: a larger picture, PDF or text file shows "Too large to preview". The media scheme answers nothing for an account that is logged out.

## Saving files

In the apps the page never writes files: the window has no file system permission and opens no dialog. To save an attachment the page calls `begin_download` with its `dirac-media` address (whole files only) and the size its event gives, and gets a handle: 120 random bits, good for that page's connection and the account's current session only, and for one download and save. `download` with the handle fetches the file from the homeserver, never from a media cache (the SDK's cache knows a file by its MXC address alone, whatever key an event gives it), and writes it, decrypted and its hash checked, a part at a time into a file of the app's cache that only the user can read. The answer must be the whole file (200), as long as `Content-Length` says; the event's size, which the sending client writes and which is often wrong, only shows progress when the homeserver states no length; it has 60 s to start and may pause 60 s at most, but has no limit in all. Progress comes on a channel; the answer gives the size and, for pictures, sound and video, the type. `save` then puts that download, or a file this page staged (an exported key, a picture it shows), under a name the page suggests, cut to 240 bytes: where the user picks in the system's Save dialog, which the backend opens, or with `destination: "downloads"` in the download folder. There a download is linked into place, and anything else written through the handle that created the file, so nothing that exists is replaced and no link is followed ("report (2).pdf"). A file the user chose to replace is replaced only once the new one is complete, and keeps its access. A new file gets the access the user's umask gives, except staged bytes the page calls `secret` (a recovery key, exported keys), which only the user can read; the access is set through the handle the backend holds, never by opening the path again. A document picked on Android is written in place, and a failure is reported as leaving it incomplete. Android and macOS always open the dialog. `cancel_save` stops the handle's operation at any step, through the end of the save. A reload or the window's end drops the page's handles and staged files, the end of the account's session drops its downloads, and the cache is emptied when the app starts. `host-tauri/src/save.rs` describes it.

## Changing the protocol

1. Change the types in `protocol/src`, and the tables in `protocol/src/table.rs` if a command or stream is added.
2. Regenerate the TypeScript and commit it with the change.
3. Bump `PROTOCOL_VERSION` when a UI built against the old version would break.

## The SDK

matrix-rust-sdk comes from our fork, [dirac-chat/matrix-rust-sdk](https://github.com/dirac-chat/matrix-rust-sdk), checked out in `sdk/` as a submodule on its `dirac` branch: a revision of upstream `main` with our own commits on top. `Cargo.toml` names its crates by path, so the web build, the backend's tests and the desktop and Android app all build the same SDK. After cloning, run `git submodule update --init`.

- To change the SDK, commit on `dirac` in `sdk/`, push the fork, and commit the new submodule revision here together with the change that needs it. Each source file our commits change says so in its first line.
- Upstream is merged into `dirac` deliberately, never as a matter of course, and every backend suite runs on every homeserver before the new revision is committed here.
