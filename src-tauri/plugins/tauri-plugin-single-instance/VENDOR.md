# Vendored: tauri-plugin-single-instance

Source: <https://github.com/tauri-apps/plugins-workspace>, `plugins/single-instance` @ v2.5.5
License: Apache-2.0 OR MIT, © Tauri Programme within The Commons Conservancy

Vendored because a second start that meets a copy on its way out was lost:
the Linux version ended with an error (the app crashed with "failed to forward
arguments to the running instance"), and the Windows and macOS versions ended
without a word, with no window anywhere.

## Local changes vs upstream

- **The running copy answers.** The callback returns whether this copy took
  the start: `false` while it is ending. The answer goes back to the second
  start as the D-Bus reply, the result of `WM_COPYDATA` (2 for a refusal), or
  one byte on the macOS socket.
- **The second start does not give up.** Refused, left without an answer, or
  faced with a copy that is gone before its name, mutex or socket is, it looks
  again every 50 ms and becomes the app itself as soon as it can. Only after
  `PATIENCE` beside a copy that keeps its place and does not answer does it
  end, with a message on stderr instead of a panic.
- **An answer from the version before** (no reply body on D-Bus, 1 on Windows)
  counts as taken.
- **The macOS socket is the user's own**: in the folder macOS keeps for each
  user, not in `/tmp`, so that every user of a Mac has a Dirac of their own.
- The callback is `Fn`, so that the place can be asked for again.
- The `semver` and `deep-link` features and the `dbus_id` option are left out:
  the app uses none of them.

`web/tests/desktop-reopen.app.mjs` drives the app through it on Linux and
Windows; the macOS socket has unit tests here, which also run on Linux.
