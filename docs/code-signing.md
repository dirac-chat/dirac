# Code signing policy

This page says who signs Dirac's programs, what the signatures mean and how a release comes to be signed.

## Windows

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

This is being set up, and SignPath Foundation has not accepted the project yet: **Windows releases made so far are not signed**, and Windows warns before it runs them. Once it is in place, the installer, the app, the small program beside it that makes thumbnails and the uninstaller each carry a signature whose publisher is SignPath Foundation, and the notes of every signed release link to this page. The libraries that the installer brings along from [NSIS](https://nsis.sourceforge.io/) are not Dirac's and are not signed in its name.

To check a download, open the file's Properties and look at Digital Signatures, or run `Get-AuthenticodeSignature` on it in PowerShell. Do not trust a file that says it is signed by anyone else.

## Team roles

Dirac is developed and published by Marduk Institute, LLC, which owns the [dirac-chat](https://github.com/dirac-chat) organization on GitHub.

| Role | Who |
| --- | --- |
| Committers and reviewers | [Members of dirac-chat](https://github.com/orgs/dirac-chat/people) |
| Approvers | [Owners of dirac-chat](https://github.com/orgs/dirac-chat/people?query=role%3Aowner) |

- Committers may change the source code. Everyone in the team has to use multi-factor authentication for both GitHub and SignPath.
- A change from anyone else comes as a pull request, and a member reviews all of it, build scripts and workflows included, before it is merged. [CONTRIBUTING.md](../CONTRIBUTING.md) describes how.
- An approver approves each signing request by hand, for one release at a time, after checking that it comes from that release's run.

## How a release is built

- Releases are built only by the public [Release workflow](../.github/workflows/release.yml), on GitHub's own runners, from a tagged commit on `master`. No program built on anybody's computer is signed or published.
- The workflow sends what it built to SignPath, which verifies that the files come from that workflow run of this repository before an approver can have them signed. First the programs the installer holds are signed, then the installer.
- SignPath signs only files that name Dirac as their product and carry the version of the release: its rules for them are in [.signpath](../.signpath).
- The workflow compares each signed file with the one it built and stops if anything but the signature differs. It then installs the signed release and stops if any program or library among the installed files is not signed.
- The private key of the certificate stays with SignPath. Nobody in the project has it.

## Other systems

- macOS: releases are not signed with an Apple Developer ID yet. Once they are, the publisher is Marduk Institute, LLC, and Apple has notarized every download.
- Android: every APK is signed with the project's own key. Its certificate's SHA-256 fingerprint is in [scripts/android-release-cert.sha256](../scripts/android-release-cert.sha256).
- Updates on Windows, macOS and Linux carry a separate signature of the project, which the app checks before it installs them.

## Privacy policy

Dirac sends nothing to its publisher: no analytics, no telemetry and no crash reports. It connects to the homeserver you sign in to, and to the few other services listed in the [privacy policy](https://dirac.chat/privacy.html), such as GitHub to look for updates.

The installer adds Dirac, its shortcuts and an entry under Installed apps, from which it can be removed, and installs Microsoft's WebView2 runtime if the computer does not have it.

If you choose to open Dirac in browser tabs as well, it makes a certificate for its own address on this computer, and both Dirac and Windows ask you before Windows trusts it. Uninstalling Dirac has Windows forget it again.

## Reporting a problem

If a file signed for Dirac does something it should not, report it as [SECURITY.md](../SECURITY.md) describes. You can also write to SignPath at support@signpath.io.
