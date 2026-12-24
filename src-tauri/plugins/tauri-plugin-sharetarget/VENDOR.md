# Vendored: tauri-plugin-sharetarget

Source: <https://gitlab.com/lafleurdeboum/tauri-plugin-sharetarget> @ v0.1.6
License: GPL-2.0-or-later, © la Fleur <lafleur@boum.org>

Vendored (not consumed from crates.io) because the upstream plugin needed
changes that are specific to dirac and that we want under our own build:

## Local changes vs upstream

- **Cold-start capture.** Upstream only handled `onNewIntent` (warm path), so a
  share that *launches* the app was dropped. We consume the launch intent
  (`activity.intent`, which persists for the activity's lifetime) lazily inside
  `popShareQueue` — i.e. when JS first drains, once it's actually ready. This is
  robust against `load()`/webview timing, the lost nudge event, and any
  boot-time activity re-creation (an in-memory enqueue at `load()` time was not).
- **Native queue + `popShareQueue` command.** Instead of only firing an event
  (which is lost if JS isn't listening yet on cold start), intents are buffered
  in a native queue and JS drains them via the new `pop_share_queue` command.
  A payload-less `share-available` event is emitted as a nudge.
- **`ACTION_SEND_MULTIPLE`.** Upstream supported a single file; we also parse
  multi-file shares (`EXTRA_STREAM` as a `Uri` list).
- **Per-item metadata.** Each shared stream is resolved to `{ uri, name, mime }`
  via the ContentResolver, returned as an `items` array (was a single `stream`).
- **Any text.** Upstream read the shared text as a plain string only, which
  Android answers with nothing for text with formatting or a list of texts;
  `ShareText.kt` takes the words of each. Unit tests in `android/src/test`.
- **Only other apps' content.** A stream is read with the app's own rights,
  so only another app's content is read (`ShareCheck.kt`): a `file://`
  address is refused, and so is a `content://` address whose provider is the
  app's own, by name or as the system resolves it, however the address is
  written. Each refused file is named to the user with the reason. The app's
  own window asks the same (`OthersContent.kt`) of what is picked for it. Unit
  tests in `android/src/test`, and a step in `web/tests/android.app.mjs`.
- **Bounded copies.** Any installed app can start a copy, so a copy is
  bounded (`ShareCopy.kt`): at most 1 GB for all the files of one share
  together, never leaving less than 100 MB free, ended 30 seconds after the page asked
  for it (an open that hangs is given up on, a read that hangs is ended by
  closing the stream), each on a worker of its own (four at most), and removed whole when it fails. Only
  the newest share's files are copied. Old copies go first: those past 30
  minutes, then the oldest beyond 1 GB. A refused copy fails with the
  reason the page names to the user. Unit tests in `android/src/test`.
- **Slow or failing senders.** Reading a share asks the sending app's
  provider for each file's type and name, and it may answer late, never, or
  with an exception. Shares are read off the main thread, one at a time in
  the order they came, with all of one share's lookups given 5 seconds
  together, each call on a worker of its own (`ShareIntake.kt`): a call that
  never returns holds that worker only; a share that cannot be read is dropped
  instead of stopping the app. Unit tests in `android/src/test`.
- **JS side.** We don't vendor the upstream `tauri-plugin-sharetarget-api` npm
  package; the (small) JS bridge lives in the web client at
  `web/src/app/utils/shareTarget.ts`.
- **build.rs.** Dropped `ios_path` (no iOS sources in this vendored copy), and
  `remove_listener` is among the commands (and in the default permissions), so
  the page can give its `share-available` listener back when it unmounts.

The page never reads a shared `content://` URI itself: `copyShare` copies the
stream into the app's cache, where the backend takes it by ID. Nor does the
page hold the copy: it shows it from the backend's media scheme
(`<base>/share/<ID>`), a range at a time, and sending hands the backend the
copy.
