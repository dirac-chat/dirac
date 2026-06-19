#!/usr/bin/env bash
set -euo pipefail

# Adds the Android share-target intent-filters to the (regenerated) Tauri
# AndroidManifest. gen/android is wiped and recreated by `tauri android init`
# on every build, so this must run after init — same pattern as the
# network_security_config patch. Idempotent: a second run is a no-op.
#
# The filters go on MainActivity (launchMode=singleTask), so a share reuses the
# live webview + Matrix session instead of spawning a second activity.

MANIFEST="${1:-src-tauri/gen/android/app/src/main/AndroidManifest.xml}"

if [ ! -f "$MANIFEST" ]; then
  echo "inject-share-intent: manifest not found: $MANIFEST" >&2
  exit 1
fi

if grep -q 'android.intent.action.SEND' "$MANIFEST"; then
  echo "inject-share-intent: share filters already present, skipping"
  exit 0
fi

tmp="$(mktemp)"
# Insert our filters right after the first </intent-filter> (the LAUNCHER one
# inside MainActivity), keeping them within that <activity> block.
awk '
  { print }
  !done && /<\/intent-filter>/ {
    print "            <intent-filter>"
    print "                <action android:name=\"android.intent.action.SEND\" />"
    print "                <category android:name=\"android.intent.category.DEFAULT\" />"
    print "                <data android:mimeType=\"*/*\" />"
    print "            </intent-filter>"
    print "            <intent-filter>"
    print "                <action android:name=\"android.intent.action.SEND_MULTIPLE\" />"
    print "                <category android:name=\"android.intent.category.DEFAULT\" />"
    print "                <data android:mimeType=\"*/*\" />"
    print "            </intent-filter>"
    done=1
  }
' "$MANIFEST" > "$tmp"
mv "$tmp" "$MANIFEST"
echo "inject-share-intent: added SEND / SEND_MULTIPLE filters to $MANIFEST"
