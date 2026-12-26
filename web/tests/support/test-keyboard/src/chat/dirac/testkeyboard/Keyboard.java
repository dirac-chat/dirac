package chat.dirac.testkeyboard;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.inputmethodservice.InputMethodService;
import android.os.Build;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.ExtractedTextRequest;
import android.view.inputmethod.InputConnection;
import android.widget.TextView;

/**
 * A keyboard without keys. What an input method can do to a text field is done
 * by a broadcast each, whose result is what the field answered:
 *
 *   am broadcast -a chat.dirac.testkeyboard.DO --es steps 'compose:@a|finish'
 *
 * The steps of one broadcast follow each other without a pause.
 */
public class Keyboard extends InputMethodService {
  static final String ACTION = "chat.dirac.testkeyboard.DO";

  private final BroadcastReceiver steps =
      new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
          String result = "ok";
          for (String step : intent.getStringExtra("steps").split("\\|")) {
            String[] parts = step.split(":", 2);
            result = take(parts[0], parts.length > 1 ? parts[1] : "");
            Log.i("TestKeyboard", step + " -> " + result);
          }
          setResultData(result);
        }
      };

  @Override
  public void onCreate() {
    super.onCreate();
    IntentFilter filter = new IntentFilter(ACTION);
    if (Build.VERSION.SDK_INT >= 33) registerReceiver(steps, filter, Context.RECEIVER_EXPORTED);
    else registerReceiver(steps, filter);
  }

  @Override
  public void onDestroy() {
    unregisterReceiver(steps);
    super.onDestroy();
  }

  @Override
  public View onCreateInputView() {
    TextView view = new TextView(this);
    view.setText("Dirac test keyboard");
    view.setHeight(Math.round(240 * getResources().getDisplayMetrics().density));
    return view;
  }

  @Override
  public boolean onEvaluateFullscreenMode() {
    return false;
  }

  @Override
  public boolean onEvaluateInputViewShown() {
    super.onEvaluateInputViewShown();
    return true;
  }

  private static int[] numbers(String value) {
    String[] parts = value.split(",");
    return new int[] {Integer.parseInt(parts[0]), Integer.parseInt(parts[1])};
  }

  private String take(String name, String value) {
    InputConnection field = getCurrentInputConnection();
    if (field == null) return "no field";
    // A space at the end does not survive the shell.
    String text = value.replace("_", " ");
    switch (name) {
      case "compose":
        return "" + field.setComposingText(text, 1);
      case "region":
        return "" + field.setComposingRegion(numbers(value)[0], numbers(value)[1]);
      case "finish":
        return "" + field.finishComposingText();
      case "commit":
        return "" + field.commitText(text, 1);
      case "delete":
        return "" + field.deleteSurroundingText(numbers(value)[0], numbers(value)[1]);
      case "select":
        return "" + field.setSelection(numbers(value)[0], numbers(value)[1]);
      case "batch":
        return "" + ("begin".equals(value) ? field.beginBatchEdit() : field.endBatchEdit());
      case "action":
        return "" + field.performEditorAction(EditorInfo.IME_ACTION_SEND);
      case "key":
        int code = KeyEvent.keyCodeFromString(value);
        field.sendKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, code));
        return "" + field.sendKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, code));
      case "read":
        return "" + field.getExtractedText(new ExtractedTextRequest(), 0).text;
      default:
        return "unknown step " + name;
    }
  }
}
