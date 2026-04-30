#!/usr/bin/env bash
set -euo pipefail

# Android build + optional install script for local development
# Usage: ./scripts/build-android.sh [--install]

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SCRIPT_DIR"

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export NDK_HOME="${NDK_HOME:-$ANDROID_HOME/ndk/27.2.12479018}"
export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-17-openjdk-amd64}"
export PATH="$ANDROID_HOME/platform-tools:$PATH"

INSTALL=false
for arg in "$@"; do
  case "$arg" in
    --install|-i) INSTALL=true ;;
  esac
done

# Init if needed
if [ ! -d "src-tauri/gen/android" ]; then
  echo "==> Running tauri android init..."
  npx tauri android init
fi

# Apply patches (idempotent)
mkdir -p src-tauri/gen/android/app/src/main/res/xml
cat > src-tauri/gen/android/app/src/main/res/xml/network_security_config.xml << 'EOF'
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
EOF

if ! grep -q 'networkSecurityConfig' src-tauri/gen/android/app/src/main/AndroidManifest.xml; then
  sed -i 's|<application|<application android:networkSecurityConfig="@xml/network_security_config"|' \
    src-tauri/gen/android/app/src/main/AndroidManifest.xml
fi

echo "==> Applying Android launcher icons..."
bash scripts/prepare-android-icons.sh

# Build
echo "==> Building APK..."
npx tauri android build --apk --target aarch64

APK="$(find src-tauri/gen/android -type f -name '*.apk' -path '*/release/*' | head -n1)"
if [ -z "$APK" ]; then
  echo "ERROR: No APK found"
  exit 1
fi
echo "==> APK: $APK"

# Sign the APK (debug key for local dev, or release key if available)
KEYSTORE="${ANDROID_KEYSTORE:-$HOME/.android/debug.keystore}"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkey -v -keystore "$KEYSTORE" -alias androiddebugkey \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass android -keypass android \
    -dname "CN=Debug,O=Android,C=US" 2>/dev/null
fi

APKSIGNER="$ANDROID_HOME/build-tools/$(ls "$ANDROID_HOME/build-tools" | sort -V | tail -1)/apksigner"
"$APKSIGNER" sign --ks "$KEYSTORE" \
  --ks-key-alias "${ANDROID_KEY_ALIAS:-androiddebugkey}" \
  --ks-pass "pass:${ANDROID_KEYSTORE_PASSWORD:-android}" \
  --key-pass "pass:${ANDROID_KEY_PASSWORD:-android}" \
  "$APK"
echo "==> APK signed"

# Install via adb if requested
if [ "$INSTALL" = true ]; then
  if ! adb devices | grep -q 'device$'; then
    echo ""
    echo "No device connected. To connect over WiFi:"
    echo "  1. Phone: Settings > Developer Options > Wireless debugging > Pair"
    echo "  2. Run: adb pair <ip>:<port>"
    echo "  3. Run: adb connect <ip>:<port>"
    echo ""
    exit 1
  fi
  echo "==> Installing on device..."
  adb install -r "$APK"
  echo "==> Done. App installed."
else
  echo ""
  echo "To install: ./scripts/build-android.sh --install"
  echo "Or manually: adb install -r $APK"
fi
