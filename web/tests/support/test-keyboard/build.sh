#!/bin/sh
# Builds the test keyboard with the Android SDK alone: build.sh <where the APK goes>
# ANDROID_HOME names the SDK; the JDK is on the path.
set -e
here=$(cd "$(dirname "$0")" && pwd)
apk=$1
tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
platform=$(ls -d "$ANDROID_HOME"/platforms/android-35/android.jar)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$tools/aapt2" compile --dir "$here/res" -o "$work/res.zip"
"$tools/aapt2" link -I "$platform" --manifest "$here/AndroidManifest.xml" -o "$work/bare.apk" "$work/res.zip"
javac -nowarn -source 11 -target 11 -classpath "$platform" -d "$work/classes" \
  "$here"/src/chat/dirac/testkeyboard/*.java
"$tools/d8" --min-api 29 --lib "$platform" --output "$work" $(find "$work/classes" -name '*.class')
(cd "$work" && "$tools/aapt" add bare.apk classes.dex >/dev/null)
"$tools/zipalign" -f 4 "$work/bare.apk" "$work/aligned.apk"
keytool -genkeypair -keystore "$work/key" -alias test -keyalg RSA -validity 1000 \
  -storepass android -keypass android -dname 'CN=Test' 2>/dev/null
"$tools/apksigner" sign --ks "$work/key" --ks-pass pass:android --out "$apk" "$work/aligned.apk"
