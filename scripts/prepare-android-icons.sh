#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/prepare-android.mjs" "$SCRIPT_DIR/../src-tauri/gen/android" icons
