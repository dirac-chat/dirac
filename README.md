# Dirac

<p align="center">
  <img src="https://dirac.chat/assets/desktop.webp" width="77%" alt="Dirac on desktop with search results beside the Astrophotography conversation">
  <img src="https://dirac.chat/assets/android.webp" width="21%" alt="The same conversation in Dirac on Android">
</p>

<p align="center"><a href="https://dirac.chat/">dirac.chat</a></p>

Dirac is a Matrix chat client for desktop, Android and the web. It supports calls, search in encrypted rooms, a send queue that survives bad connections, and controls for notifications and media.

Dirac's Matrix side is its own backend on [matrix-rust-sdk](https://github.com/matrix-org/matrix-rust-sdk). In the desktop and Android apps it runs natively inside the app. On the web it runs as WebAssembly in workers that all of the app's tabs share, so several tabs use one session. What Dirac keeps there (your sign-in, encryption keys and messages) lies in the browser's profile and is not encrypted by Dirac, so use it in a browser profile that is yours alone.

## Get Dirac

Use the web app at [app.dirac.chat](https://app.dirac.chat), or install the latest release:

| Platform | Download |
| --- | --- |
| Windows (x64) | [Dirac_x64-setup.exe](https://github.com/dirac-chat/dirac/releases/latest/download/Dirac_x64-setup.exe) |
| macOS (Apple silicon and Intel) | [Dirac_universal.dmg](https://github.com/dirac-chat/dirac/releases/latest/download/Dirac_universal.dmg) |
| Linux (x86_64) | [Dirac_x86_64.AppImage](https://github.com/dirac-chat/dirac/releases/latest/download/Dirac_x86_64.AppImage), [Dirac_amd64.deb](https://github.com/dirac-chat/dirac/releases/latest/download/Dirac_amd64.deb), [Dirac_x86_64.rpm](https://github.com/dirac-chat/dirac/releases/latest/download/Dirac_x86_64.rpm) |
| Android 10 or later | [Dirac.apk](https://github.com/dirac-chat/dirac/releases/latest/download/Dirac.apk) |

The desktop apps update themselves through the built-in updater. macOS builds are not yet signed with an Apple Developer ID, so macOS blocks the first launch until you allow the app under System Settings > Privacy & Security.

### Windows: the installer is not signed

Dirac is a new project and its Windows installer carries no publisher's signature yet. Windows therefore shows "Windows protected your PC" the first time you run it. If you downloaded it from this page, choose More info, then Run anyway. Windows 11 computers with Smart App Control switched on block it without that choice; use the [web app](https://app.dirac.chat) there.

To check the file first, compare its SHA-256 with the one GitHub shows beside it on the [release page](https://github.com/dirac-chat/dirac/releases/latest): `Get-FileHash Dirac_x64-setup.exe` in PowerShell prints it. [docs/code-signing.md](docs/code-signing.md) says how a release is built and who may sign it.

## Features

### Calls

- Call rooms with voice calls, video calls and screen sharing, through an embedded Element Call. The room type is chosen when a room is created, and call rooms can be added to spaces.
- Call rooms show avatar badges for the people currently in the call, and participants' avatars appear inside the call.
- A call that fails to start is retried automatically. If it still fails, the error is shown with its details and with actions to retry or close.
- The microphone and camera choice is kept, and a call started with the camera off begins as a voice call.

### Search and mentions

- Search works in encrypted rooms. Messages are indexed on the device, older history is backfilled in the background, and the index of each room can be inspected, reset or deleted in settings.
- Filters for media type, date range, rooms, link domains, reactions and mentioned users.
- Results show reaction summaries and open the matching message or thread. Search stays responsive with very large histories.
- Recent Mentions lists your mentions in a room across its indexed history, optionally including mentions of your display name. Where encrypted indexing is unavailable it scans the history in batches and reports how far back it has looked.
- Display names set for a specific room are honored in mentions, highlights and notifications.

### Sending

- A message that cannot be sent stays in the timeline marked as failed, with actions to retry or delete it.
- Messages written while offline wait for the connection and go out by themselves when it returns.
- Messages sent from one tab arrive in a room in the order they were sent, files and text alike.
- A file shows in the timeline with its upload's progress and a way to cancel it once it is prepared; very large files in a browser go up from a card above the composer first. Messages and files still on their way, once saved on the device, survive a crash or restart and go out by themselves at the next start. [docs/sending.md](docs/sending.md) has the details and the limits.
- Several files can be queued at once and rearranged before sending, by dragging or with the keyboard.
- Text typed with one attachment becomes its caption. Text typed with several attachments is sent as its own message after the last file.
- Dirac offers to compress large images before upload, and converts HEIC and HEIF photos to JPEG so that every recipient can open them.

### Media

- The image viewer has a gallery for each message with a thumbnail strip, arrow-key navigation, and zoom by scrolling, dragging and clicking. A reply can target one specific image.
- Consecutive image messages from one sender can be drawn as a single compact group, as wrapping rows or as a carousel. Each image keeps its own reactions and replies.
- Captions on images and videos, editable after sending.
- Thumbnails for images, including animated thumbnails for animated images. Received HEIC images are decoded for display.
- Image metadata can be inspected in the viewer: generation parameters and character card data, with buttons to copy them.
- Media Auto Load has three settings (always, Wi-Fi only, never) and can be set per room. With auto-load off, each item has a View button.
- Videos shorter than 5 minutes loop, videos of 15 seconds or less play muted on their own when auto-load is on, and videos remember the volume and mute state you chose.
- Avatars, custom emoji and stickers are cached on the device. Decrypted media is shared in memory between the timeline and the viewer.
- Downloads show progress and use predictable file names. Desktop asks where to save, and Android downloads natively.
- Link previews are richer for X/Twitter posts (quoted posts, translations, media and counters), start YouTube embeds at the linked time, and can be collapsed.

### Emoji and stickers

- A large preview with the name appears when you hover over or hold an emoji or reaction. The custom emoji used in a message open in an Emojis drawer.
- Suggestions and reaction shortcuts are ranked by the emoji you actually send and react with. This history syncs between your devices, encrypted with your recovery key.
- Stickers can be sent as replies and into threads.
- An option shrinks emoji and sticker files before upload while keeping transparency and animation. Existing packs can be optimized too, and profile pictures have the same option.
- Packs can be deleted and the personal pack can be reset.

### Hidden media, privacy and encryption

- Any image, video, sticker or link preview can be hidden locally, and all media from a chosen sender can be filtered. Hidden items are blurred until you reveal them, and a reveal can be undone.
- Spoilers, sender filters and single hides follow one set of rules everywhere: in the timeline, in link previews, in reply previews and in the image viewer. Hidden videos never autoplay.
- The list of filtered users sits next to the ignored users in settings and can sync between your devices.
- Location metadata is always removed from images you upload.
- In encrypted rooms, Dirac asks once before it fetches link previews.
- Recovery flows for encryption, verification of your devices and of other users with emoji or a QR code, clearer errors for messages that cannot be decrypted, support for the key backup preference shared between Matrix clients, and a note on messages decrypted with keys that were shared on invite.

### Notifications

- Separate notification levels for regular messages and for mentions and highlights, set globally and per room.
- The per-room menu (Regular Messages, @mentions & highlights, Suppress @room, Mute Room) is stored with your account, so it is the same on all your devices. A device can opt out and keep room settings of its own.
- Mute Room uses the standard Matrix mute rule, so other clients show the same rooms as muted.
- Keywords match whole words or substrings.
- Local notifications, unread badges and mention highlights are decided by the same rules, against the text as displayed.
- Unread and mention indicators appear on the taskbar, the dock, the tray icon and the browser tab.

### Rooms and timeline

- First-class threads. A reply you send in a thread appears there at once.
- Polls with live results, a clear closed state and a list of voters.
- Rooms can be pinned and reordered by drag and drop.
- The member list groups members by presence.
- Message menu items to copy the text, download the image, and show or hide deleted and edited text.
- Links to messages, including messages inside threads, open at the linked message and keep it in view while history loads.
- Every room state event is described in plain words.
- The app reopens where you left off.
- Smaller additions: round avatars, a `YYYY-MM-DD` date format, file names on code blocks, and permissions for managing emoji and stickers in rooms and spaces.
- A crash stays in the area where it happens. That area shows an error with a Try again button and a Copy details button, and the rest of the app keeps working.

### Mobile and Android

- An Android app, built from the same client.
- Other Android apps can share images, files and links to Dirac, into a room chosen in a room picker.
- Settings, the share picker and attachment viewers open full screen. Menus, reaction lists and read receipts open as bottom drawers.
- Swipe between the room list and the timeline in both directions, and between settings pages.
- Messages are edited in the main composer, and the emoji board swaps places with the keyboard.
- Wi-Fi only media loading follows what Android reports about metered networks.

### Desktop

- Apps for Windows, macOS and Linux with a built-in updater.
- A tray icon with a menu, and an option to close to the tray. On macOS the menu bar icon has variants for unread messages and mentions.
- An HTTP or SOCKS5 proxy for all of the app's traffic, including downloads and the update check. Calls can be disabled, because WebRTC can expose your IP address despite a proxy.
- External links open in the system browser, after a confirmation that can be switched off.
- Only one instance of the app runs at a time.

## Build from source

Prerequisites:

- Node.js 26.13.1 (see `.nvmrc`)
- Rust 1.100 (see `rust-toolchain.toml` and `backend/rust-toolchain.toml`; rustup installs it on first use)
- For the web client in a browser: the `wasm-bindgen` command in the version the backend is locked to. `node scripts/build-backend-web.mjs --wasm-bindgen-version` prints it, and `cargo install wasm-bindgen-cli --version <version> --locked` installs it.
- The system packages that Tauri 2 needs on your platform: see [Tauri prerequisites](https://tauri.app/start/prerequisites/)

```sh
git clone --recurse-submodules https://github.com/dirac-chat/dirac.git
cd dirac
npm ci
npm ci --prefix web

npm run backend:web               # the backend for the web client, in web/backend-pkg
npm start --prefix web            # web client dev server on http://localhost:8080
npm run tauri dev                 # desktop app in dev mode (starts the dev server itself)

npm run build --prefix web        # web client production build in web/dist
bash scripts/build-production.sh  # desktop installers in src-tauri/target/release/bundle
```

The matrix-rust-sdk fork is a submodule in `backend/sdk`; in a clone made without `--recurse-submodules`, run `git submodule update --init`. The web client in a browser needs `npm run backend:web` first, and again after any change in `backend/` (add `-- --fast` while developing). The desktop and Android apps build the backend natively and do not need it.

On Windows, run `powershell -ExecutionPolicy Bypass -File scripts/build-production.ps1` for the desktop build. A plain `npm run tauri build` fails without an updater signing key; both scripts skip the updater files when none is set.

Tests: `npm test` for the tooling in `scripts/` and the push gateway in `gateway/`, `npm test --prefix web` with `npm run typecheck --prefix web` for the web client, and `cargo test --workspace` in `backend/` for the backend.

- Web client details, self-hosting, browser suites and performance tooling: [web/README.md](web/README.md)
- The backend, its protocol and its live tests: [backend/README.md](backend/README.md)
- Android builds: [docs/android.md](docs/android.md)
- The push gateway for Android notifications: [gateway/README.md](gateway/README.md)
- Release procedure: [AGENTS.md](AGENTS.md)

## Documentation

- [docs/notifications.md](docs/notifications.md): notification levels, per-room settings and how they sync
- [docs/sending.md](docs/sending.md): the outbox, failed sends and offline behavior
- [docs/media.md](docs/media.md): media loading, hiding, compression and caching
- [docs/search.md](docs/search.md): the encrypted search index and Recent Mentions
- [docs/android.md](docs/android.md): building and testing the Android app
- [docs/code-signing.md](docs/code-signing.md): the code signing policy
- [docs/windows-store.md](docs/windows-store.md): the package for the Microsoft Store, where Dirac is not yet
- [CHANGELOG.md](CHANGELOG.md): user-visible changes in every release
- [CONTRIBUTING.md](CONTRIBUTING.md): how to contribute

## Support and security

Questions and bug reports go in the [issue tracker](https://github.com/dirac-chat/dirac/issues) or to support@dirac.chat. To report a security problem privately, see [SECURITY.md](SECURITY.md). The website is [dirac.chat](https://dirac.chat), with the [privacy policy](https://dirac.chat/privacy.html).

## License and credits

Dirac is published by Marduk Institute, LLC and licensed under [AGPL-3.0-only](LICENSE).

The web client includes code from [Cinny](https://github.com/cinnyapp/cinny), copyright (c) Ajay Bura and contributors, licensed under AGPL-3.0-only.
