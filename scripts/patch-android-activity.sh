#!/usr/bin/env bash
set -euo pipefail

# Make the manifest's adjustResize actually resize the WebView under Tauri's
# edge-to-edge activity.
#
# MainActivity calls enableEdgeToEdge(), which sets decorFitsSystemWindows=false.
# That makes android:windowSoftInputMode="adjustResize" inert: the window never
# shrinks for the soft keyboard, so the IME draws over the WebView and the
# composer / timeline don't move (the keyboard jank). We consume the IME inset
# ourselves and pad the content view by it, reproducing adjustResize behavior
# while keeping the edge-to-edge look. When the keyboard is hidden the inset is
# 0 and the CSS safe-area keeps handling the nav bar as before.
#
# `src-tauri/gen/android` is gitignored and recreated by `tauri android init`,
# so this re-runs after init like the manifest patches. Idempotent: a second run
# is a no-op once the listener is present.

GEN_DIR="${1:-src-tauri/gen/android}"
ACTIVITY="$(find "$GEN_DIR/app/src/main/java" -name MainActivity.kt 2>/dev/null | head -1)"

if [ -z "$ACTIVITY" ] || [ ! -f "$ACTIVITY" ]; then
  echo "patch-android-activity: MainActivity.kt not found under $GEN_DIR" >&2
  exit 1
fi

if grep -q 'setOnApplyWindowInsetsListener' "$ACTIVITY"; then
  echo "patch-android-activity: IME inset handling already present, skipping"
  exit 0
fi

# Preserve whatever package Tauri generated (keyed off the app identifier).
PKG="$(grep -m1 '^package ' "$ACTIVITY")"

cat > "$ACTIVITY" << EOF
$PKG

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // Edge-to-edge makes the manifest's adjustResize inert (see
    // scripts/patch-android-activity.sh). Consume the IME inset and pad the
    // content view by it so the WebView resizes above the soft keyboard.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      view.setPadding(0, 0, 0, ime)
      insets
    }
  }
}
EOF

echo "patch-android-activity: added IME inset handling to $ACTIVITY"
