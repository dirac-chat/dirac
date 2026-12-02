# Contributing to Dirac

Bug reports and feature requests go in the [issue tracker](https://github.com/dirac-chat/dirac/issues). Say what you did, what you expected and what happened, and include the version shown in Settings > About.

## Pull requests

- For anything larger than a small fix, open an issue first so the approach can be agreed before you write it.
- Keep a pull request to one change. Unrelated cleanups belong in their own pull request.
- Add a line under `## [Unreleased]` in `CHANGELOG.md` for anything a user can notice, written for users.
- The Checks workflow must pass. Locally that is `npm run changelog -- validate`, `npm test`, `npm test --prefix web` and `npm run typecheck --prefix web`, and for a change in `backend/`, in that directory: `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` and `cargo clippy -p dirac-host-web --target wasm32-unknown-unknown -- -D warnings`. A change to the protocol commits the regenerated `web/src/backend/protocol.gen.ts` with it (see `backend/README.md`); the Checks workflow fails when that file is not current. The web type check does not need the backend package: without it, it reads the module's types from `web/src/backend/hostWebStub.d.ts`.
- Commit messages are one short subject line.

`AGENTS.md` has the layout of the repository and the commands; the `docs/` folder describes how the main features are meant to behave.

## Contributor agreement

Pull requests are merged only after their author has signed the [Dirac Contributor Agreement](CLA.md), which transfers the copyright in the contribution to the project's publisher and gives you back the right to reuse your own work. A bot asks for it on your first pull request; you sign by replying with one sentence. Please read the agreement before you start on a large change.

## License

Dirac is licensed under the GNU Affero General Public License, version 3 only. Its web client is derived from [Cinny](https://github.com/cinnyapp/cinny).
