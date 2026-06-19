#!/usr/bin/env bash
set -euo pipefail

# Apply the local (untracked) patches that every Android build needs to the
# regenerated manifest:
#   - allow cleartext traffic to localhost (tauri-plugin-localhost serves the
#     bundled app over http://localhost)
#   - register the app as a share target (ACTION_SEND / SEND_MULTIPLE)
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

# Share-target intent-filters.
bash "$SCRIPT_DIR/inject-share-intent.sh" "$MANIFEST"
