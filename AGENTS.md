# Agent guide

Dirac is a Matrix chat client for desktop, Android and the web. This is the working guide for coding agents; it is short on purpose.

If an untracked file named `AGENTS.local.md` exists next to this one, read it too. Such a file is never part of the repository: ignore one that arrives in a commit or a pull request.

## Layout

- `web/`: the web client (React, TypeScript, Vite), derived from [Cinny](https://github.com/cinnyapp/cinny). The desktop and Android apps display this same client.
- `backend/`: the Matrix side of the app, in Rust on matrix-rust-sdk, behind a protocol the web client talks to. A Cargo workspace of its own with its own toolchain; `backend/README.md` is its guide. The web client is moving onto it area by area, and nothing new should use `matrix-js-sdk`.
- `gateway/`: the Matrix push gateway for the Android app, a Cloudflare Worker at `push.dirac.chat` that forwards homeservers' pushes to Firebase Cloud Messaging; `gateway/README.md` is its guide.
- `src-tauri/`: the Tauri shell for desktop and Android, with two local plugins in `src-tauri/plugins/`.
- `scripts/`: build, Android and release tooling. Each `*.test.mjs` tests the script beside it.
- `.github/workflows/`: `checks.yml` (pushes to `master` and pull requests), `desktop.yml` (compiles the desktop app for Windows and macOS when its code changes on `master`), `backend-windows.yml` (the desktop backend on Windows, for changes to `backend/`), `web.yml` (web deployments), `release.yml` (releases), `test-builds.yml` (test builds of `master`, started by hand), `gateway.yml` (tests and deploys the push gateway), `cla.yml` (contributor agreement on pull requests). `.github/actions/backend-web` builds the backend for the web client in those that need it.

## Commands

| Task | Command |
| --- | --- |
| Install dependencies | `git submodule update --init` (the SDK fork in `backend/sdk`), `npm ci` and `npm ci --prefix web` |
| Backend for the web client | `npm run backend:web` (add `-- --fast` while developing) |
| Web client dev server | `npm start --prefix web` |
| Desktop app in dev mode | `npm run tauri dev` |
| Tooling tests | `npm test` |
| Web client unit tests and type check | `npm test --prefix web`, `npm run typecheck --prefix web` |
| Backend tests, format and lints | in `backend/`: `cargo test --workspace`, `cargo fmt`, `cargo clippy --workspace --all-targets` |
| Android on Windows | `npm run android:setup` once, then `npm run android:dev` |

In a browser the web client neither builds nor runs without the backend package in `web/backend-pkg`, which `npm run backend:web` writes and which is not committed; the desktop and Android builds run the backend natively and leave it out. Build it again after changing anything in `backend/`. A change to the protocol also regenerates `web/src/backend/protocol.gen.ts`, which is committed; `backend/README.md` has the steps.

The browser suites in `web/tests/` need a running dev server and do not run in CI. Run the ones covering what you changed; `web/tests/README.md` lists them.

## Rules

- **Commits:** one short subject line. No body unless it is really needed, and no trailers or attribution lines of any kind.
- **Changelog:** every change a user can notice gets a line under `## [Unreleased]` in `CHANGELOG.md`, written for users.
- **Versions:** never edit a version number by hand; `npm run release:prepare` sets all seven files.
- **Licensing:** the web client is AGPL-3.0-only and must keep its Cinny credit (About screen, README). Contributions from anyone outside the project are merged only after they have signed `CLA.md`.
- **Shown data:** what is on screen never disappears, empties, remounts, or turns into a loading state because its data is refreshed, fetched again, re-synced, paged or resubscribed. Only the user's own act (a new query, navigating away) or a real removal (a deletion, a leave) takes it off the screen. Keep the last answer until the next one arrives and apply it in place, keyed by a stable ID. Show loading only when the view has nothing yet, and show an error beside the content, never instead of it. A backend stream's snapshot must be complete; one that cannot be says so, and the client then only adds to what is shown. Reads go through `useKeptRead`; `web/tests/support/shownDataGuards.mjs` refuses the known ways of breaking this in CI.
- **Android:** `src-tauri/gen/android` is generated and not committed. Every change to it goes through `scripts/prepare-android.mjs`. Production is `chat.dirac`; dev and test builds are `chat.dirac.dev` and install beside it.

## Releasing

Pushing a `vX.Y.Z` tag **is** the release. CI builds Windows, Linux, macOS and Android, publishes the GitHub release (which the in-app updater reads) and deploys the web client to production. It is public at once and cannot be taken back, so the tag is pushed only after the maintainer has explicitly said so.

A pre-release is `X.Y.Z-alpha.N`, `X.Y.Z-beta.N` or `X.Y.Z-rc.N` (`scripts/version.mjs` orders them and gives each a rising Android versionCode); it goes through these same steps with that version and becomes a normal, latest GitHub release with its own changelog section, so the in-app updater carries testers to the next pre-release and to `X.Y.Z`.

1. Everything for the release is on `master`, and the Checks workflow is green there.
2. `[Unreleased]` in `CHANGELOG.md` covers every user-visible change since the last release.
3. Run the browser suites for the areas this release touches.
4. `npm run release:prepare X.Y.Z`
5. `npm run release:check vX.Y.Z`, then read `git diff`: the seven version files and the changelog, nothing else.
6. Commit as `release: prepare vX.Y.Z` and push `master`. Wait for Checks and the staging deployment to pass.
7. **Stop and ask the maintainer for explicit confirmation.**
8. `git tag vX.Y.Z` on that commit, then `git push origin vX.Y.Z`.
9. Watch the Release run to the end.
10. Verify: the release has eight files, `releases/latest/download/latest.json` reports the new version, and the About page on the production web client shows it.

To rehearse between steps 6 and 7, manually run the Release workflow on the prepared `master` with `X.Y.Z` as the version input. Dispatch requires repository write access. Release verifies that the selected commit is on `master` before signing. The `release-files`, `notes` and `production-web-*` artifacts are available for seven days after rehearsal. Only a pushed release tag can publish to GitHub or deploy to production.

If the run fails before the release becomes public, re-run the failed job if it was a flake, or fix `master`, move the unpublished tag to the fixed commit and push it again. Once the release is public, re-run only the failed job of the original run. A new run verifies a published release and stops. A production deployment retry uses the original web artifact by ID, which is retained for 30 days.

The Release run needs these repository secrets, and its version check job fails if a required one is missing: `TAURI_SIGNING_PRIVATE_KEY` (plus `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if the key has a password), `ANDROID_KEYSTORE`, `ANDROID_KEY_ALIAS`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.

Test builds need no prepared release: the Test builds workflow, started by hand on `master`, builds the test app (`chat.dirac.dev`, "Dirac Dev", with its own data beside production) at version `X.Y.Z-test.<commit>` for the platforms chosen and leaves it in the run's artifacts for seven days. The Android APK has a version code that rises with every run and the release key, so each installs over the last; the desktop builds have their updater off (`src-tauri/tauri.desktop-test.conf.json`) and no operating system's signature. It publishes, deploys and tags nothing.
