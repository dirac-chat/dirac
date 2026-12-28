import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  APP_THEME,
  APPEARANCE,
  DARK_BACKGROUND,
  LIGHT_BACKGROUND,
  appearanceResources,
  prepareAndroidAppearance,
  withAppTheme,
} from './prepare-android-appearance.mjs';
import { prepareAndroid } from './prepare-android.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function fixture(t) {
  const tempRoot = realpathSync(tmpdir());
  const root = mkdtempSync(join(tempRoot, 'dirac-appearance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, 'app/src/main');
  const java = join(main, 'java/chat/dirac/dev');
  mkdirSync(java, { recursive: true });
  writeFileSync(join(java, 'MainActivity.kt'), 'package chat.dirac.dev\n\nclass MainActivity : TauriActivity() {}\n');
  const manifest = join(main, 'AndroidManifest.xml');
  writeFileSync(manifest, `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:icon="@mipmap/ic_launcher" android:theme="@style/Theme.dirac_dev">
    <activity android:name=".MainActivity" android:configChanges="uiMode" />
  </application>
</manifest>`);
  return { root, main, manifest, activity: join(java, 'MainActivity.kt') };
}

test('the launch theme is the app theme, in place of the template one', () => {
  const replaced = withAppTheme('<manifest><application android:icon="x" android:theme="@style/Theme.other">\n</application></manifest>');
  assert.match(replaced, new RegExp(`<application android:icon="x" android:theme="@style/${APP_THEME}">`));
  assert.equal(replaced.split('android:theme=').length, 2);
  const added = withAppTheme('<manifest><application android:icon="x"></application></manifest>');
  assert.match(added, new RegExp(`<application android:theme="@style/${APP_THEME}" android:icon="x">`));
  assert.equal(withAppTheme(added), added);
  assert.throws(() => withAppTheme('<manifest />'), /application element missing/);
});

test('writes the resources, the Kotlin object and the theme, and does it again unchanged', (t) => {
  const f = fixture(t);
  prepareAndroidAppearance(f.root);
  const once = readFileSync(f.manifest, 'utf8');
  prepareAndroidAppearance(f.root);
  assert.equal(readFileSync(f.manifest, 'utf8'), once);
  assert.match(once, /android:theme="@style\/Theme\.Dirac"/);
  for (const [folder, text] of Object.entries(appearanceResources)) {
    assert.equal(readFileSync(join(f.main, 'res', folder, 'dirac_appearance.xml'), 'utf8'), text);
  }
  assert.equal(readFileSync(join(f.main, 'java/chat/dirac/appearance/Appearance.kt'), 'utf8'), APPEARANCE);
});

test('the window, the splash and the bars follow the theme the resources resolve to', () => {
  const { values, 'values-night': night, 'values-v31': v31 } = appearanceResources;
  assert.match(values, /<color name="dirac_background">@color\/dirac_light_background<\/color>/);
  assert.match(night, /<color name="dirac_background">@color\/dirac_dark_background<\/color>/);
  assert.match(values, /<bool name="dirac_light_bars">true<\/bool>/);
  assert.match(night, /<bool name="dirac_light_bars">false<\/bool>/);
  for (const item of ['windowBackground', 'statusBarColor', 'navigationBarColor']) {
    assert.match(values, new RegExp(`name="android:${item}">@color/dirac_background<`), item);
  }
  assert.match(v31, /name="android:windowSplashScreenBackground">@color\/dirac_background</);
  assert.match(v31, /<style name="DiracSplashLight"[\s\S]*?@color\/dirac_light_background[\s\S]*?<\/style>/);
  assert.match(v31, /<style name="DiracSplashDark"[\s\S]*?@color\/dirac_dark_background[\s\S]*?<\/style>/);
  // Looked up by name only, so kept from the release build's shrinking.
  assert.match(appearanceResources.raw, /tools:keep="@style\/DiracSplashLight,@style\/DiracSplashDark"/);
  // The page's own background, which it paints first.
  const colors = readFileSync(join(repoRoot, 'web/folds/src/theme/color.css.ts'), 'utf8');
  const container = (marker) => {
    const rest = colors.slice(colors.indexOf(marker));
    return /Container: "(#[0-9A-F]{6})"/.exec(rest)[1];
  };
  assert.equal(container('createGlobalTheme(`.${lightTheme}`'), LIGHT_BACKGROUND);
  assert.equal(container('createGlobalTheme(`.${darkTheme}`'), DARK_BACKGROUND);
  const page = readFileSync(join(repoRoot, 'web/index.html'), 'utf8').toUpperCase();
  assert.ok(page.includes(`:ROOT { BACKGROUND: ${LIGHT_BACKGROUND};`));
  assert.ok(page.includes(`:ROOT.DARK-THEME { BACKGROUND: ${DARK_BACKGROUND};`));
});

test('MainActivity takes its appearance before the activity starts and when the webview is made', (t) => {
  const f = fixture(t);
  prepareAndroid(f.root, 'activity');
  const activity = readFileSync(f.activity, 'utf8');
  assert.match(activity, /import chat\.dirac\.appearance\.Appearance/);
  // Before the activity starts (an activity in a process being ended,
  // which finishes at once, takes none).
  assert.match(
    activity,
    /override fun onCreate[^{]*\{[\s\S]*?\n\s+Appearance\.start\(this\)[^}]*?super\.onCreate\(savedInstanceState\)/
  );
  assert.doesNotMatch(activity, /enableEdgeToEdge\(\)/);
  assert.match(activity, /this\.webView = webView\n\s+Appearance\.attach\(this, webView, insetOrigins\)/);
  assert.ok(readFileSync(join(f.main, 'java/chat/dirac/appearance/Appearance.kt'), 'utf8') === APPEARANCE);
});

test('the page is listened to on its own origins, in its top frame only', () => {
  assert.match(APPEARANCE, /addWebMessageListener\(webView, "diracAppearance", origins\)/);
  assert.match(APPEARANCE, /if \(isMainFrame && data != null\)/);
  assert.match(APPEARANCE, /Color\.parseColor\("#F7F7F7"\)/);
  assert.match(APPEARANCE, /Color\.parseColor\("#1C1C1C"\)/);
  // Its first paint is told the theme kept, before the page's own scripts.
  assert.match(APPEARANCE, /addDocumentStartJavaScript\(webView, "window\.__diracKeptTheme = \$kept;", origins\)/);
  // The bars' icons follow the page's theme, not the system's.
  assert.match(APPEARANCE, /SystemBarStyle\.auto\(Color\.TRANSPARENT, Color\.TRANSPARENT, isDark\)/);
  // The splash follows a chosen theme from Android 12 on, where it began, also
  // for a choice made before the app told the system there.
  assert.match(APPEARANCE, /SDK_INT < Build\.VERSION_CODES\.S\) return[\s\S]*getString\(SPLASH, null\) == chosen\) return[\s\S]*setSplashScreenTheme\(theme\)/);
  assert.doesNotMatch(APPEARANCE, /TIRAMISU/);
});
