#!/bin/sh
# Runs the Mac app's notification test against macOS itself, which takes
# notifications only from an app bundle: puts the test binary into one,
# signed ad hoc, and opens it. Asks the user nothing (quiet delivery).
#   test-mac-notifications.sh <test binary of src-tauri>
set -eu
# Not in the system's temporary folder, whose apps macOS gives no notifications.
work=$(mktemp -d "$(cd "$(dirname "$1")" && pwd)/notification-test.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
app="$work/Dirac Notification Test.app"
mkdir -p "$app/Contents/MacOS"
cp "$1" "$app/Contents/MacOS/test"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>chat.dirac.notification-test</string>
	<key>CFBundleName</key>
	<string>Dirac Notification Test</string>
	<key>CFBundleExecutable</key>
	<string>test</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>LSUIElement</key>
	<true/>
</dict>
</plist>
PLIST
codesign --force --sign - "$app"
open -W --stdout "$work/out" --stderr "$work/err" "$app" --args \
  --ignored --exact mac_notifications::tests::macos_shows_the_picture --test-threads=1
cat "$work/out" "$work/err"
grep -q '^test result: ok. 1 passed' "$work/out"
