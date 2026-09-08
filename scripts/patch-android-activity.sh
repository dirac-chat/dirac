#!/usr/bin/env bash
set -euo pipefail
# IME inset handling for Tauri's edge-to-edge activity; shared with Windows.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/prepare-android.mjs" "${1:-src-tauri/gen/android}" activity
