#!/usr/bin/env bash
set -euo pipefail
# Shared Windows/Linux patches: localhost, keyboard resize, connectivity, sharing.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/prepare-android.mjs" "${1:-src-tauri/gen/android}" manifest
