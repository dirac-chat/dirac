# Android

Dirac for Android is the web client in `web/` running inside the Tauri shell in `src-tauri/`, with the backend (`backend/host-tauri`) running natively in the app. This document covers what is specific to Android: how the generated project is prepared, the pinned toolchain, the developer workflow on Windows, keyboard and composer behavior, debugging, and the two local plugins.

## Firebase Cloud Messaging

Android builds can use Firebase Cloud Messaging for notifications. Place the
Firebase Android configuration at `src-tauri/google-services.json` before
preparing the Android project. Dirac and Dirac Dev are separate Android apps
(`chat.dirac` and `chat.dirac.dev`) in the same Firebase project. The JSON can
contain both Android app registrations. You can also supply the config in the
generated project's `app/google-services.json` for local builds. Without the
config, the build leaves out Firebase and its messaging service.

The Android release and test-build workflows use the repository secret
`ANDROID_GOOGLE_SERVICES_JSON` for the raw JSON containing both registrations.
If it is missing, the workflows put a warning in the log and job summary and
build without push. Set the repository variable `DIRAC_REQUIRE_FIREBASE` to
`1` once the secret is in place to make missing configuration fail the build.

The `android.app.mjs` suite enables its closed-app push case when both
`DIRAC_TEST_PUSH_URL` (the fake gateway's Matrix notify URL) and
`DIRAC_TEST_PUSH_CAPTURE` (its capture endpoint) are set. The case uses a
debug APK built without Firebase so that Firebase startup will not replace the
throwaway test token. Android's adb shell hands the captured event to the debug
receiver. The suite then checks Android's active notifications.

With `ANDROID_TEST_PUSH_WAKE=1`, the same suite adds a 30-push burst, a push
during forced Doze, and process death with a batch pending. The debug transport
temporarily grants the app the wake exemption that Android supplies for a
high-priority FCM delivery. The suite reports receipt-to-handover and wake
service elapsed times from debug logs with opaque queue keys.

While the native notifier is absent, `ANDROID_TEST_PUSH_NO_NOTIFIER=1`
runs the push cases after login. It checks that the real backend reports
`Failed` for the missing notifier and keeps the failed push on disk. A native
`Failed` leaves later pushes for that account queued behind it.

The app durably records pushes before handing them to WorkManager. A drain
runs for at most 130 seconds and hands one event per account to the backend at
a time, with up to four accounts in flight. A delivered high-priority message
can start the `Receiving messages` short service and hold a wake lock for up to
150 seconds. The worker releases the service when it finishes or needs to
retry. Normal-priority messages only schedule the worker. Until the notifier
is available, Android 12 and later use expedited WorkManager alone. Android
10 and 11 use regular work in that case because their expedited workers need
the notifier's foreground notification.

A successful backend callback removes a queue entry. The worker drops none for
failing: a push that failed stays for a later batch, its room behind the
account's others and its account behind the others, so that it holds up neither.
Within a room the order stays: one that fails for the first time is tried once
more before the later ones go. Firebase keeps at most a hundred messages for a
phone that is offline: past that it drops them all and says only that it did
(`onDeletedMessages`). The queue then holds one entry for every account, which
becomes one of its own for each as soon as the backend names them
(`Backend::push_tags`), so that one whose homeserver is down has only itself
tried again. For each, the backend announces what is still unread
(`Backend::catch_up_within`). After process death, unacknowledged entries can be
handed over again, so the join relies on the core's event deduplication and the
notifier's persisted account/event ledger.
The startup recovery provider reschedules durable entries if the process
died before WorkManager committed the work request.

## App identities

| | Production | Development |
| --- | --- | --- |
| Identifier | `chat.dirac` | `chat.dirac.dev` |
| Name | Dirac | Dirac Dev |
| Config | `src-tauri/tauri.conf.json` | the same, overlaid with `src-tauri/tauri.dev.conf.json` |

- The two identities install side by side. Development and test builds never use the production identifier.
- A release build loads the bundled client from Tauri's own origin, `http://tauri.localhost`, which the app answers itself: nothing listens on a port. The backend runs inside the app and answers media on `http://dirac-media.localhost`.
- The backend's own connections to homeservers are not under `network_security_config.xml`. It applies the same rule itself: https, or http to the device itself (`localhost`, `127.0.0.1`, `::1`) and nothing else, for the address the user gives, what discovery and `.well-known` return, and redirects (`backend/core/src/transport.rs`). Certificates are checked by Android's own verifier, through `rustls-platform-verifier`; the backend does not start if it cannot be set up (`backend/host-tauri/src/tls.rs`).
- A debug build loads the dev server. The URL is compiled in from `DIRAC_DEV_URL`; without it the build falls back to `http://localhost:9080`.
- The minimum Android SDK level is 29.

## The generated project

`src-tauri/gen/android` is created by `tauri android init`. It is not committed and can be regenerated at any time, which discards manual edits. A web deployment cannot change the manifest or activity of an installed APK. Every change to the generated project therefore goes through one script:

```
node scripts/prepare-android.mjs [genDir] [mode]
```

The script is idempotent, accepts Windows and Unix line endings, and fails with a message when an expected anchor is missing. Windows, Linux and release builds all call it, and so do Tauri's hooks (`scripts/before-build.mjs`, the `beforeBuildCommand` and `beforeDevCommand`) before every `tauri android build` and `tauri android dev`, however it is started, for 64-bit and 32-bit ARM alike (Tauri names the latter's platform `androideabi`). The Windows `-Dev` path prepares the project itself before it sets up dev signing, so the hook's second run there finds it prepared and changes nothing. A build that skips it ships without the keyboard handling, share filters and permission below, and without the certificate verifier: release and local builds therefore check that the built APK's dex files define the verifier's class (`scripts/check-android-apk.mjs`; a class only referred to does not count) and fail without it. The check covers that class's presence after shrinking, not every method the backend calls on it.

| Mode | Applies |
| --- | --- |
| `all` (default) | Everything below |
| `manifest` | Toolchain, manifest and activity patches |
| `activity` | The activity patch only |
| `icons` | Launcher icons only |
| `share` | Share intent filters only; the first argument is the manifest path |

The scripts `prepare-android-manifest.sh` and `prepare-android-icons.sh` are thin wrappers that call the same script with one mode.

| Patch | Why |
| --- | --- |
| `network_security_config.xml` permitting cleartext for the certificate revocation hosts of the verifier's component, and in debug builds and those for the test rig (`DIRAC_WEBVIEW_INSPECTION`) for `localhost` and `127.0.0.1` | A debug build loads the dev server over local HTTP (through `adb reverse`), and the test rig's homeserver is reached the same way. The revocation lists are fetched over HTTP by design; the list is the component's own (`scripts/android-revocation-hosts.txt`, tied to its version). All other cleartext from the WebView stays blocked. A release build needs no exception for the app itself: it answers `http://tauri.localhost` itself |
| `file_paths.xml` with the app's own `Pictures` folder alone | What the app's file provider can hand another app: the picture a camera takes for a file input. Tauri's template offers the whole cache and shared storage |
| `ACCESS_NETWORK_STATE` permission | Needed by the connectivity plugin; the app manifest is the only reliable place for it |
| `android:windowSoftInputMode="adjustResize"` on `MainActivity` | Keyboard resize, see below |
| Intent filters for `SEND` and `SEND_MULTIPLE` with `*/*` on `MainActivity` | Sharing into Dirac from other apps |
| `android:roundIcon` and launcher icons in every `mipmap` density | Icons are copied from `web/public/res/android/` (48, 72, 96, 144, 192 px) |
| `MainActivity.kt` replaced by an activity that enables edge-to-edge and pads the content view by the keyboard inset | Keyboard resize, see below |
| Toolchain pins in the Gradle files | See "Pinned toolchain" |

The toolchain patch sets the Android Gradle Plugin version, the Gradle wrapper URL and checksum, removes the separate Kotlin plugin and its options, adds Java 8 compile options, updates the generated Rust build task to the current Gradle exec API, and applies `scripts/android-gradle-settings.gradle` from `settings.gradle`.

That settings script runs on every Gradle invocation, after Tauri regenerates its plugin list:

- It converts the generated dependency list (project and Maven dependencies) to a Groovy script (`app/tauri-dependencies.gradle`). The lint analyzer crashes on applied Kotlin build scripts, and lint stays enabled.
- It copies each plugin's Android sources into `src-tauri/gen/android/dirac-plugins/` and points Gradle at the copy, so the shared Cargo cache is never modified.
- In the copies it removes the Kotlin plugin and `kotlinOptions`, raises `compileSdk` to at least 37, and creates the empty `consumer-rules.pro` that three published plugins reference but do not ship.

Tests: `npm test` runs `scripts/*.test.mjs`, including the preparation and console-filter tests. `powershell -NoProfile -File scripts/build-android.test.ps1` tests the launcher's dependency probe.

## Pinned toolchain

| Component | Version |
| --- | --- |
| Android Gradle Plugin | 9.5.3 |
| Gradle | 9.9.3, wrapper checksum pinned |
| Kotlin | 2.2.10, built into the Android Gradle Plugin |
| Android SDK platform | 37 (compile; Android 17). The app targets 36. |
| Android build-tools | 36.0.0 |
| Android NDK | 27.2.12479018 |
| JDK | 17 (the setup script installs 17.0.20.1+1) |
| Rust | 1.100, default target `aarch64-linux-android` |
| Node.js | 26.13.1 |
| Tauri CLI | 2.12.6 |

Change a version in `scripts/prepare-android-toolchain.mjs`, `scripts/setup-android.ps1` or `scripts/build-android.ps1`, never in the generated project.

## Developing on Windows

| Command | Effect |
| --- | --- |
| `npm run android:setup` | Installs a JDK, the SDK command-line tools, platform 37, build-tools 36.0.0, the NDK and the Rust ARM64 target into `.android-tools/`. Downloads are checksum-verified. Nothing global is changed. |
| `npm run android:check` | Verifies the JDK, SDK, NDK, build-tools, Node, npm, rustup and the Rust target, then exits |
| `npm run android:dev` | Builds a debug app, installs it on the connected device and runs it against a live dev server |
| `npm run android:build` | Builds a standalone Dirac Dev APK |
| `npm run android:install` | Builds the standalone APK and installs it with `adb install -r` |

| Option | Default | Meaning |
| --- | --- | --- |
| `-Port` | 8080 | Dev server port (1024 to 65535) |
| `-Device SERIAL` | the only device | Required when several devices are connected |
| `-DeviceWaitSeconds` | 30 | How long to wait for the device (0 to 300) |
| `-Target` | `aarch64` | `aarch64`, `armv7`, `i686` or `x86_64`; `android:dev` uses the device's own architecture |
| `-RawLogs` | off | Disables console filtering |

- From PowerShell use `npm.cmd run android:dev -- -Port 8081`. The `npm.ps1` shim swallows `--`, and npm then treats the flags as its own.
- Tools are resolved in this order: `JAVA_HOME`, `ANDROID_HOME` or `ANDROID_SDK_ROOT`, and `NDK_HOME` if set; then `.android-tools/`; then an Android Studio installation or the default SDK location. Without `NDK_HOME`, the pinned NDK is preferred, then the newest one installed.
- Environment changes last only for the command. The Gradle user home defaults to `.android-tools/gradle`.
- Missing npm dependencies in the root or in `web/` are installed with `npm ci`. A missing Rust target is added.
- The generated project is initialized with the development identity on first use. An existing project with a different identity is not reused: move `src-tauri/gen/android` aside and run the command again.
- When Cargo's home and the checkout are on different drives, Kotlin incremental compilation is turned off in the generated project, because its cache cannot relate paths across drives.

Signing: builds are signed with `.android-tools/signing/debug.keystore` if it exists, otherwise with `.android/debug.keystore` in the user profile, which is created when missing (alias `androiddebugkey`). To keep updating an app that was installed from another machine, copy that machine's debug keystore to `.android-tools/signing/debug.keystore`. Standalone APKs are release-mode builds, so the client is bundled and works without a dev server; they are still signed with the debug key.

Live development: `android:dev` runs `adb reverse` for the port, starts the dev server on `127.0.0.1` with that port, and sets `DIRAC_DEV_URL` to `http://localhost:<port>`. With several devices connected it also needs device names that Tauri can tell apart.

Device discovery: each adb call is limited to 5 s. If no usable device answers, the launcher restarts the adb server once, and only when no other authorized device and no pending authorization would be interrupted. `ADB_USB_LEGACY=1` is set for the launcher's own process only. For wireless debugging, run `adb pair IP:PAIRING_PORT`, then `adb connect IP:DEBUGGING_PORT`.

Console output in `android:dev` is filtered:

- Decryption and history diagnostics are grouped into one notice per session.
- At most 5 ordinary and 5 error lines pass per 5 s. Fatal lines always pass. Lines over 240 characters are shortened.
- Framework chatter below warning level is dropped. Build tool output passes unchanged.
- The full log is saved to `.android-tools/logs/android-dev-<time>-<pid>.log`.

On Linux, `scripts/build-android.sh [--install]` initializes the project if needed, applies the manifest and icon preparation, and builds and signs an ARM64 APK from `tauri.conf.json`.

## Keyboard and composer

### Native resize

- Tauri's activity enables edge-to-edge. Under edge-to-edge the window does not shrink for the keyboard, so `adjustResize` alone has no effect.
- The prepared `MainActivity` sets a window-insets listener on the content view and pads it by the keyboard's bottom inset. The webview then resizes above the keyboard.
- The viewport meta tag carries `interactive-widget=resizes-content` so the page layout follows the same resize.

### Expected layout

- The room header stays fixed. The timeline shrinks. The composer sits directly above the keyboard.
- When the user is following the live end of the timeline, it stays pinned to the bottom through the resize.
- Composer controls do not blur the editor. The formatting toolbar and its toggle, the attach button, Send, "Jump to Latest" and autocomplete suggestions cancel the default focus change on `mousedown`.
- Send keeps the keyboard up on purpose, so several messages can be sent in a row. Its disabled state uses `aria-disabled`, because a real `disabled` would suppress the `mousedown` that keeps the keyboard up.

### Inline emoji board

On phones and tablets the emoji and sticker board takes the keyboard's place inside the composer. Desktop keeps the popover.

| Item | Value |
| --- | --- |
| Keyboard height | Drop in `visualViewport.height` from the tallest viewport seen |
| Smallest drop treated as a keyboard | 150 px |
| Height before any keyboard was measured | 280 px |
| Panel height while the keyboard is on screen | 0 |
| Panel height otherwise | The last measured keyboard height |
| Panel height while the board's search is focused | Viewport minus composer minus 80 px, at least 160 px |
| Close fallback | 500 ms |

- The last keyboard height is cached across room switches.
- On close, the editor is focused first and the panel stays mounted until the keyboard has appeared. The composer hands its space to the keyboard without dropping and bouncing. If no keyboard appears within 500 ms the panel closes anyway.
- The board stays open after an emoji is picked. Picking a sticker closes it. The Android back action closes it.
- The search box stays mounted when switching between the emoji and sticker tabs. While it is focused, taps on tabs, categories and emoji do not take focus from it.
- The read-receipt bar is hidden while the board is open.

### Input method quirks

- `visualViewport.height` is the reliable signal for whether the keyboard is up. `document.activeElement` is not: the input method can detach while the active element is unchanged.
- React registers `touchstart` as passive, so a React touch or pointer handler cannot cancel it. Canceling needs a native listener added with `{ passive: false }`.
- Selecting an inline void element (a mention or custom emoji, `contenteditable=false`) detaches the input method and dismisses the keyboard. CSS `pointer-events` and `user-select` do not prevent it.
- Tapping a mention or emoji is therefore canceled at `touchstart`, the editor is focused and the caret is placed after the element.
- While the inline board is open, that tap moves the caret but does not focus the editor (`focusOnInlineVoidTap` is off). Focusing would start the board's close hand-off.
- Mention and emoji wrappers must not carry `contentEditable=false` on the element that holds the caret spacer. Only the visual span is non-editable. Otherwise deleting next to one selects it and drops the keyboard.
- The editor skips its own key handlers during composition (`isComposing`, key code 229, or the editor's composing state), so shortcuts and submit never interrupt predictive text.
- Caret jumps with predictive-text keyboards are fixed in the editor library from `slate-react` 0.126. The pinned versions are `slate` 0.147.4, `slate-dom` 0.147.3 and `slate-react` 0.147.6.

### Open bug: caret onto a custom emoji

Moving the caret onto a custom emoji by dragging the caret handle, or with hardware arrow keys, still dismisses the keyboard. Skipping voids in the arrow-key handling is cheap but does not fix dragging. The complete fix is to model custom emoji as decorated text instead of void elements, which touches insertion, serialization and deletion.

## Debugging the WebView over adb

A dev build exposes the WebView's devtools socket. Forward it and use the Chrome DevTools Protocol:

```
adb shell cat /proc/net/unix | grep webview_devtools_remote_
adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>
curl localhost:9222/json
```

Drive the page with `Runtime.evaluate`, `Input.dispatchTouchEvent` and `Input.dispatchKeyEvent`. Read `visualViewport.height` to check the keyboard state.

## Local plugins

Both live in `src-tauri/plugins/` and are registered on Android only.

### tauri-plugin-connectivity

- Answers whether the device's current default network is metered. The command `plugin:connectivity|is_metered` returns `{ metered }`; the event `metered-changed` carries `{ metered }`.
- No network at all is reported as metered. A denied permission also reports metered.
- One function computes the value from the active network. Network callbacks only trigger a recomputation; their own data is never used, because under a VPN on API 29 and 30 it can describe a different network.
- Repeated identical values are not emitted, except once on every resume. Events sent while the webview was frozen can be lost, so the listener must tolerate repeats.
- The desktop build of the plugin is a stub that reports unmetered and emits nothing. The web client treats every non-Android platform as unmetered.
- The `ACCESS_NETWORK_STATE` permission comes from `scripts/prepare-android.mjs`. The plugin's own manifest entry must not be relied on.

### tauri-plugin-sharetarget

- A vendored plugin under GPL-2.0-or-later. Its `VENDOR.md` records the origin and the local changes and must stay with the code.
- Receives `SEND` and `SEND_MULTIPLE` intents and buffers them in a native queue. The web client drains the queue with `plugin:sharetarget|pop_share_queue`.
- `share-available` is an event without payload that only prompts a drain. It is sent again on resume while the queue is not empty, and the client also drains when the page becomes visible.
- A share that launches the app is read from the launch intent on the first drain, once the client is ready. A relaunch from the recent-apps list does not repeat an old share.
- Each share has `contentType`, optional `text`, `receivedAt` and `items` of `{ uri, name, mime }`. The client ignores shares older than 30 minutes.
- File bytes are read in the client from the `content://` URI, with a 30 s limit per file. A file that cannot be read is dropped; the rest of the share continues.

## Automated test coverage

- The Kotlin of the push queue and of the plugins has unit tests, which run on the build machine's JVM and in no workflow: in the generated project, `gradlew testUniversalDebugUnitTest :tauri-plugin-notifier:testDebugUnitTest :tauri-plugin-sharetarget:testDebugUnitTest`. `DiracNotificationsTest` runs the notifications themselves on Android's own framework classes (Robolectric), which Gradle fetches from Maven Central for this task alone.
- The keyboard, composer and inline emoji board checks run in desktop Chromium with touch emulation and an Android user agent. Vendor keyboards and their predictive text are not part of any automated suite.
- Worth checking by hand on a phone after changing the composer: accept suggestions and space-triggered corrections mid-message and next to an emoji; insert two mentions and delete back through them; tap suggestions in new and edited messages.
- Touch gestures in the timeline, the back gesture, and long presses on images, messages and reactions are covered with emulated touch only.
- Notification icons, HEIC send and receive, and the media caches have no automated coverage in the Android WebView.
