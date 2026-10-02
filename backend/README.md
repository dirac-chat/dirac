# Backend

The Matrix side of Dirac: [matrix-rust-sdk](https://github.com/matrix-org/matrix-rust-sdk) behind a protocol that the UI talks to. The UI never imports an SDK. It opens streams, keeps a replica of what they carry, and changes things only through commands.

| Crate | What it is |
| --- | --- |
| `protocol` | The message envelope, every payload type, and the tables of commands and streams. Generates the TypeScript the UI imports. |
| `core` | The backend itself: the account registry, and per account the SDK client, its sync and the handlers. No host dependencies; builds for native targets and for `wasm32`. |
| `host-web` | The web host: `core` compiled to WebAssembly, running in workers that every tab shares. One hub worker holds the account registry; each account has a worker of its own. |

Every account has a *slot*, a random name that is fixed before login. It names the account's stores and, on the web, its worker. The UI names accounts by MXID.

## Commands

| Task | Command |
| --- | --- |
| Check both targets | `cargo check --workspace` and `cargo check -p dirac-core --target wasm32-unknown-unknown` |
| Unit tests | `cargo test --workspace` |
| Regenerate the UI's types | `cargo run -p dirac-protocol --bin gen_ts -- ../web/src/backend/protocol.gen.ts` |
| Build the package the web client loads | `npm run backend:web` in the repository root (add `-- --fast` while developing) |
| Format and lint | `cargo fmt --all` and `cargo clippy --workspace --all-targets` |

Run them in this directory: it has its own toolchain file, newer than the one the app shell builds with.

## Live tests

`core/tests/live.rs` drives the backend against a real homeserver the way the UI would. The tests do nothing unless both variables are set:

| Variable | Value |
| --- | --- |
| `DIRAC_TEST_HOMESERVER` | The homeserver's base URL. It must offer simplified sliding sync. |
| `DIRAC_TEST_ACCOUNTS` | A JSON array of `{"user": "...", "password": "..."}`, at least nine accounts. |

Use a throwaway homeserver and accounts made for the purpose. The tests create rooms and devices and never clean them up.

The same two variables drive the browser suite `web/tests/backend.browser.mjs`, which runs the web host in real browsers; `web/tests/README.md` describes it.

## Files

The bytes of a file never travel in the protocol. The UI hands a file to the host, which gives it a name; a command such as `media.upload` then names the file with a `FileRef`, and the backend takes it from the host. A file is used once. On the web the tab posts the bytes to the account's worker; other hosts take files in their own way.

## Changing the protocol

1. Change the types in `protocol/src`, and the tables in `protocol/src/table.rs` if a command or stream is added.
2. Regenerate the TypeScript and commit it with the change.
3. Bump `PROTOCOL_VERSION` when a UI built against the old version would break.

The SDK is a pinned revision of its `main` branch, set in `Cargo.toml` and bumped deliberately.
