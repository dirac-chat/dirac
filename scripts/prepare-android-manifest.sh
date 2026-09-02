#!/usr/bin/env bash
set -euo pipefail

# Apply the local (untracked) patches that every Android build needs to the
# regenerated manifest:
#   - allow cleartext traffic to localhost (tauri-plugin-localhost serves the
#     bundled app over http://localhost)
#   - resize the webview on soft-keyboard show (windowSoftInputMode=adjustResize)
#   - register the app as a share target (ACTION_SEND / SEND_MULTIPLE)
#   - ACCESS_NETWORK_STATE, for tauri-plugin-connectivity's metered-network
#     signal. This is the load-bearing declaration: the merged manifest blames
#     the permission on this injection. The plugin's own library manifest
#     declares it too, but only redundantly/best-effort — do not drop this line
#     expecting the library merge to cover it.
#
# `src-tauri/gen/android` is gitignored and recreated by `tauri android init`,
# so these must run after init in every build/dev path. `tauri android dev`
# preserves an existing manifest, so re-running is a cheap idempotent no-op.

GEN_DIR="${1:-src-tauri/gen/android}"
MANIFEST="$GEN_DIR/app/src/main/AndroidManifest.xml"
XML_DIR="$GEN_DIR/app/src/main/res/xml"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ ! -f "$MANIFEST" ]; then
  echo "prepare-android-manifest: manifest not found: $MANIFEST" >&2
  exit 1
fi

# Cleartext to localhost / 127.0.0.1.
mkdir -p "$XML_DIR"
cat > "$XML_DIR/network_security_config.xml" << 'XMLEOF'
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
XMLEOF

if ! grep -q 'networkSecurityConfig' "$MANIFEST"; then
  sed -i 's|<application|<application android:networkSecurityConfig="@xml/network_security_config"|' \
    "$MANIFEST"
fi

# Soft-input mode: resize the webview when the keyboard appears instead of
# panning the whole window up (the unset default). With adjustResize the
# bottom-anchored composer and the 100dvh drawers ride above the keyboard
# rather than the timeline lurching off the top of the screen. Anchored on
# android:configChanges, which Tauri only emits on MainActivity.
if ! grep -q 'windowSoftInputMode' "$MANIFEST"; then
  sed -i 's|\(android:configChanges="[^"]*"\)|\1\n            android:windowSoftInputMode="adjustResize"|' \
    "$MANIFEST"
fi

# Network-state permission (ConnectivityManager + default-network callbacks).
if ! grep -q 'android.permission.ACCESS_NETWORK_STATE' "$MANIFEST"; then
  sed -i 's|\(<uses-permission android:name="android.permission.INTERNET" />\)|\1\n    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />|' \
    "$MANIFEST"
fi

# Share-target intent-filters.
bash "$SCRIPT_DIR/inject-share-intent.sh" "$MANIFEST"

# IME inset handling so adjustResize actually resizes the edge-to-edge WebView.
bash "$SCRIPT_DIR/patch-android-activity.sh" "$GEN_DIR"

# NOTE: the dev/test applicationId (chat.dirac.dev "Dirac Dev") is NOT set here.
# It comes from the `identifier` in src-tauri/tauri.dev.conf.json, which the
# .dev-local wrappers pass via `--config` to every `tauri android` command so
# the build, install, AND launch all target chat.dirac.dev consistently.
# Production CI passes no overlay, so it stays chat.dirac.
