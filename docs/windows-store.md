# Dirac in the Microsoft Store

The installer on the release page is the Windows download of Dirac. The Microsoft Store can carry the same programs as well, in a package of its own (MSIX). It is a second way to get Dirac, not a replacement, and nothing about it changes the installer or its updates. **Dirac is not in the Store yet**; this page says how its package is made and what is different in it.

## What is different

The package holds the same `Dirac.exe` and `dirac-thumbnails.exe` as the installer, and one small program more, `dirac-thumbnails-relay.exe`. `dirac-update.exe`, the window that installs an update, stays out. The app asks Windows at its start whether it runs from a package (`src-tauri/src/store_package.rs`), and then:

| | Installer | Store package |
| --- | --- | --- |
| Signature | none yet | Microsoft's, made when the Store publishes it |
| Updates | Dirac's own updater | the Store; Dirac's updater is not even loaded, and Settings > About says so, with a button that opens the Store's downloads and updates (`src-tauri/src/store.rs`, which any other store's build can use) |
| Data | `chat.dirac` in the user's AppData | `chat.dirac.store` in the package's own AppData |
| Uninstalling | keeps the data unless its box is ticked | Windows deletes the data with the app; the key to it stays in Credential Manager, of no use without the data |
| Notifications | under an ID the app registers, with the class that takes clicks in the registry | under the package's ID, with the class that takes clicks named in the manifest: a click brings the window in front, and on a notification the app left behind when it crashed starts it |
| Browser tabs | HTTP, or HTTPS with a certificate the user lets Windows trust | HTTP only: nothing of Dirac's runs at an uninstall that could take the certificate back |
| Single running copy | one, `chat.dirac` | one, `chat.dirac.store`: each has its own, and a second start of either brings its own window back |
| Browser tabs' port | one the system picked at the first use, kept in the app's data | the same, its own: the two never ask for the same port |
| Camera and microphone (calls) | Windows' privacy settings for desktop apps | the manifest declares both, which a packaged app needs to use them; Windows' privacy settings list the app by its own name |
| WebView2 | the installer installs it where it is missing | not in the package: Windows 11 and an updated Windows 10 have it. On a Windows 10 without it, the app cannot open its window |
| Files saved and opened | where the user chooses | the same: Windows redirects only what the app writes to AppData |
| Start with Windows, links that open Dirac | Dirac has neither | neither |
| Thumbnail worker | runs from the installation's folder | runs from a copy in the package's data folder, started by `dirac-thumbnails-relay.exe` outside the package: Windows would let what the app starts itself read the package's data. The confinement is the same |

Both can be installed and run at once. They are two installations with a sign-in each and share nothing: installing one signs nobody out of the other, and removing the Store package leaves the installer's data and its key as they were. Someone who moves to the Store version signs in there and verifies it like a new device; the other keeps its session until it is uninstalled.

The package is for x64. Windows 11 on Arm runs it under emulation, as it runs the installer's programs; an arm64 package would need an arm64 build of every program, which the release does not make.

## How the package is made

`scripts/msix.mjs` writes the manifest, gathers the programs and the icons (`src-tauri/windows/store`) and packs them with the Windows SDK's tools. The Microsoft Store package workflow (`.github/workflows/microsoft-store.yml`) runs it on GitHub: it downloads the installer of a published release, takes `Dirac.exe` and `dirac-thumbnails.exe` out of it, builds the relay and leaves `Dirac_x64.msix` in the run's `microsoft-store` artifact for seven days. The package is unsigned; the Store signs it. The workflow submits and publishes nothing, and has no permission to.

It is no part of a release. It starts by itself when a Release run that published one is over, so no release waits for it, holds its package or fails with it, and only while all four of these repository variables are set, copied exactly from Product management > Product identity in Partner Center:

| Variable | Partner Center |
| --- | --- |
| `STORE_IDENTITY_NAME` | Package/Identity/Name |
| `STORE_PUBLISHER` | Package/Identity/Publisher (`CN=...`) |
| `STORE_PUBLISHER_DISPLAY_NAME` | Package/Properties/PublisherDisplayName |
| `STORE_APP_NAME` | the reserved app name |

It can also be started by hand, with the version of any published release:

    gh workflow run microsoft-store.yml -f version=X.Y.Z

While none of the variables is set, a run by hand uses a made-up identity and calls its artifact `microsoft-store-test`: that shows the packing works, and the package can be tested (below), but the Store would refuse it. With only some of them set it fails. A release older than the package itself does not know that a store updates it; the workflow packs one for a test only, and says so.

The Store takes only rising versions of four numbers that end in 0, and knows no pre-releases. `2.0.0-alpha.6` is package version 2.0.6.0, `2.0.0` is 2.0.999.0 and `2.0.1` is 2.0.1999.0.

## Testing it

Windows installs a package only with a signature it trusts, so for a test it is signed with a certificate made on the test computer, whose subject is the manifest's publisher (`New-SelfSignedCertificate`, `signtool sign /fd SHA256`, the certificate imported into the machine's Trusted People). `web/tests/support/desktopPlatform.mjs` starts an installed package for the desktop suites when `DIRAC_APP_ID` names it.
