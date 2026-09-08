#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/prepare-android.mjs" "${1:-src-tauri/gen/android/app/src/main/AndroidManifest.xml}" share
