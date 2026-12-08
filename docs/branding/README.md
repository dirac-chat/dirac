# Dirac's logo

Ready-made files for the places outside this repository that take a picture.

| File | For |
| --- | --- |
| `avatar-1024.png` | The GitHub organization's avatar, and any other account's profile picture. Square, the mark on white; sites round its corners themselves. |
| `store-icon-512.png` | The Google Play listing's app icon (512 × 512, full square: Play masks it itself). |
| `social-preview-1280x640.png` | The repository's social preview (Settings → Social preview on GitHub). |
| `icon.svg` | The app icon: the mark on its white field with rounded corners. The desktop and web icons are drawn from it. |
| `mark-on-light.svg`, `mark-on-dark.svg` | The mark alone, for a light or a dark ground. |
| `mark-mono.svg` | The mark in one color, for places that tint it themselves. |

Colors: near-black `#16171A` on light grounds, off-white `#F4F4F5` on dark ones, and the azure `#2676DF` for the ring.

The app's own copies are in `web/public/res/` (web), `src-tauri/icons/` (desktop, and `android/` for the launcher) and the notifier plugin's `dirac_notification.xml` (Android's status bar). Below 48 px they use a heavier drawing of the ring, made for small sizes: draw a small size from those files, never by scaling a large one down.
