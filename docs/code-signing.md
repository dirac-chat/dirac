# Code signing policy

This page says who signs Dirac's programs, what the signatures mean and how a release comes to be signed.

## Windows

**Windows releases are not signed.** Windows warns before it runs the installer, and starts over with every version, because the file is all it can know an unsigned program by. [README.md](../README.md#windows-the-installer-is-not-signed) says what you see and how to check the file you downloaded. Do not trust a Dirac installer that says it is signed by anyone: there is none.

A signature needs a certificate from an authority that has checked the publisher. SignPath Foundation, which signs open source projects for free, takes only projects that are already established, and Dirac is too new for that. Until there is a certificate this page is about the releases as they are; when there is one, it will name the publisher to look for before the first signed release comes out.

## Team roles

Dirac is developed and published by Marduk Institute, LLC, which owns the [dirac-chat](https://github.com/dirac-chat) organization on GitHub.

| Role | Who |
| --- | --- |
| Committers and reviewers | [Members of dirac-chat](https://github.com/orgs/dirac-chat/people) |
| Approvers | [Owners of dirac-chat](https://github.com/orgs/dirac-chat/people?query=role%3Aowner) |

- Committers may change the source code. Everyone in the team has to use multi-factor authentication for GitHub, and for whatever signs the releases once something does.
- A change from anyone else comes as a pull request, and a member reviews all of it, build scripts and workflows included, before it is merged. [CONTRIBUTING.md](../CONTRIBUTING.md) describes how.
- An approver gives the word for every release, and would approve every signature: one release at a time, after checking that it comes from that release's run.

## How a release is built

- Releases are built only by the public [Release workflow](../.github/workflows/release.yml), on GitHub's own runners, from a tagged commit on `master`. No program built on anybody's computer is signed or published.
- The workflow can have its Windows programs signed by SignPath, and that part of it is switched off. Switched on, it sends what it built there, first the programs the installer holds and then the installer, compares each signed file with the one it built, and stops if anything but the signature differs or if any program among the installed files is not signed. The rules for what may be signed are in [.signpath](../.signpath).

## Other systems

- macOS: releases are not signed with an Apple Developer ID yet. Once they are, the publisher is Marduk Institute, LLC, and Apple has notarized every download.
- Android: every APK is signed with the project's own key. Its certificate's SHA-256 fingerprint is in [scripts/android-release-cert.sha256](../scripts/android-release-cert.sha256).
- Updates on Windows, macOS and Linux carry a separate signature of the project, which the app checks before it installs them.

## Privacy policy

Dirac sends nothing to its publisher: no analytics, no telemetry and no crash reports. It connects to the homeserver you sign in to, and to the few other services listed in the [privacy policy](https://dirac.chat/privacy.html), such as GitHub to look for updates.

The installer adds Dirac, its shortcuts and an entry under Installed apps, from which it can be removed, and installs Microsoft's WebView2 runtime if the computer does not have it.

If you choose to open Dirac in browser tabs as well, it makes a certificate for its own address on this computer, and both Dirac and Windows ask you before Windows trusts it. Uninstalling Dirac has Windows forget it again.

## Reporting a problem

If a Dirac download, or a file that says it is one, does something it should not, report it as [SECURITY.md](../SECURITY.md) describes.
