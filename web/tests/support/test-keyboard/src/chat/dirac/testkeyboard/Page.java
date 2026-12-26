package chat.dirac.testkeyboard;

import android.app.Activity;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.WebView;
import android.widget.FrameLayout;

/** A page of the harness in the system's WebView, open to the tests: `--es url <address>`. */
public class Page extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    WebView.setWebContentsDebuggingEnabled(true);
    WebView view = new WebView(this);
    view.getSettings().setJavaScriptEnabled(true);
    view.getSettings().setDomStorageEnabled(true);
    FrameLayout frame = new FrameLayout(this);
    frame.addView(view);
    // The page ends above the keyboard, as in the app: Android does not see to it by itself.
    if (Build.VERSION.SDK_INT >= 30) {
      getWindow().setDecorFitsSystemWindows(false);
      frame.setOnApplyWindowInsetsListener(
          (padded, insets) -> {
            Insets space =
                insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
            padded.setPadding(space.left, space.top, space.right, space.bottom);
            return WindowInsets.CONSUMED;
          });
    }
    setContentView(frame);
    view.loadUrl(getIntent().getStringExtra("url"));
  }
}
