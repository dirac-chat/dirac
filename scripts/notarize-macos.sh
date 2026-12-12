#!/usr/bin/env bash
# The last step of a macOS release signed with the Developer ID (release.yml): notarizes the
# disk image, whose app Tauri notarized before packing it, and checks the app in both
# downloads, the disk image and the updater's archive.
#   TEAM_ID, NOTARY_KEY, NOTARY_KEY_ID, NOTARY_ISSUER: notarize-macos.sh <bundle folder>
# The runner's bash is 3.2.
set -euo pipefail

bundle="$1"
work="$(mktemp -d)"
mounted=''
cleanup() {
  if [ -n "$mounted" ]; then hdiutil detach "$mounted" -force > /dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
fail() { echo "::error::$1" >&2; exit 1; }

one() {
  local found
  found="$(find "$1" -maxdepth 1 -name "$2")"
  if [ "$(grep -c . <<< "$found")" != 1 ]; then fail "Expected one $2 in $1"; fi
  printf '%s\n' "$found"
}
dmg="$(one "$bundle/dmg" '*.dmg')"
archive="$(one "$bundle/macos" '*.app.tar.gz')"

# A Developer ID certificate of this team, issued by Apple, for this very app. macOS ties what
# the user allowed the app (its Keychain entry, the camera, the microphone) to exactly this.
requirement="identifier \"chat.dirac\" and anchor apple generic
  and certificate 1[field.1.2.840.113635.100.6.2.6] exists
  and certificate leaf[field.1.2.840.113635.100.6.1.13] exists
  and certificate leaf[subject.OU] = \"$TEAM_ID\""

check_app() {
  local details
  codesign --verify --deep --strict --verbose=2 -R="$requirement" "$1" ||
    fail "The app in $2 is not signed with the Developer ID of $TEAM_ID"
  details="$(codesign --display --verbose=4 "$1" 2>&1)"
  grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*runtime' <<< "$details" || fail "The app in $2 lacks the hardened runtime"
  grep -q '^Timestamp=' <<< "$details" || fail "The signature of the app in $2 has no timestamp"
  details="$(codesign --display --entitlements - --xml "$1" 2> /dev/null)"
  for entitlement in com.apple.security.device.camera com.apple.security.device.audio-input; do
    grep -q "$entitlement" <<< "$details" || fail "The app in $2 lacks $entitlement"
  done
  xcrun stapler validate "$1" || fail "The app in $2 carries no notarization ticket"
}

key="$work/notary.p8"
(umask 077 && printf '%s\n' "$NOTARY_KEY" > "$key")
notary() { xcrun notarytool "$@" --key "$key" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER"; }
field() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]] ?? ""))' "$1"; }

# notarytool also ends well when Apple refuses the file.
answer="$(notary submit "$dmg" --wait --timeout 2h --output-format json)"
if [ "$(field status <<< "$answer")" != Accepted ]; then
  printf '%s\n' "$answer"
  notary log "$(field id <<< "$answer")" || true
  fail 'Apple did not notarize the disk image'
fi
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"

mkdir "$work/disk" "$work/archive"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$work/disk" > /dev/null
mounted="$work/disk"
check_app "$work/disk/Dirac.app" 'the disk image'
tar -xzf "$archive" -C "$work/archive"
check_app "$work/archive/Dirac.app" "the updater's archive"
echo 'Both downloads hold the notarized app.'
