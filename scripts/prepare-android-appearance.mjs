import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// How the Android app looks around and before the page, in the page's theme:
// the system splash and the window behind the webview (the launch theme,
// written here as resources), the webview's own background until the page
// paints, and the system bars' icons (chat.dirac.appearance.Appearance, which
// MainActivity calls). Both backgrounds are Background.Container in
// web/folds/src/theme/color.css.ts, which web/index.html paints first.

export const LIGHT_BACKGROUND = '#F7F7F7';
export const DARK_BACKGROUND = '#1C1C1C';

/** The application's theme in the manifest. */
export const APP_THEME = 'Theme.Dirac';

const header = `<?xml version="1.0" encoding="utf-8"?>
<!-- Written by scripts/prepare-android-appearance.mjs. -->
`;

/** Resource files by their folder under res/. */
export const appearanceResources = {
  values: `${header}<resources>
    <color name="dirac_light_background">${LIGHT_BACKGROUND}</color>
    <color name="dirac_dark_background">${DARK_BACKGROUND}</color>
    <color name="dirac_background">@color/dirac_light_background</color>
    <bool name="dirac_light_bars">true</bool>
    <style name="Base.${APP_THEME}" parent="Theme.Material3.DayNight.NoActionBar">
        <item name="android:windowBackground">@color/dirac_background</item>
        <item name="android:statusBarColor">@color/dirac_background</item>
        <item name="android:navigationBarColor">@color/dirac_background</item>
        <item name="android:windowLightStatusBar">@bool/dirac_light_bars</item>
        <item name="android:windowLightNavigationBar">@bool/dirac_light_bars</item>
    </style>
    <style name="${APP_THEME}" parent="Base.${APP_THEME}" />
</resources>
`,
  'values-night': `${header}<resources>
    <color name="dirac_background">@color/dirac_dark_background</color>
    <bool name="dirac_light_bars">false</bool>
</resources>
`,
  // The system splash (Android 12 and later) in the theme's background, with
  // the app's icon. DiracSplashLight and DiracSplashDark are the next start's
  // when the user chose a theme (Appearance.kt).
  'values-v31': `${header}<resources>
    <style name="${APP_THEME}" parent="Base.${APP_THEME}">
        <item name="android:windowSplashScreenBackground">@color/dirac_background</item>
    </style>
    <style name="DiracSplashLight" parent="${APP_THEME}">
        <item name="android:windowSplashScreenBackground">@color/dirac_light_background</item>
    </style>
    <style name="DiracSplashDark" parent="${APP_THEME}">
        <item name="android:windowSplashScreenBackground">@color/dirac_dark_background</item>
    </style>
</resources>
`,
  // The release build drops resources nothing names in code: Appearance.kt
  // looks the two splash themes up by name.
  raw: `${header}<resources xmlns:tools="http://schemas.android.com/tools"
    tools:keep="@style/DiracSplashLight,@style/DiracSplashDark" />
`,
};

/** The application element of `manifest` with the launch theme. */
export function withAppTheme(manifest) {
  if (!/<application\b/.test(manifest)) throw new Error('Android application element missing');
  return manifest.replace(/<application\b[^>]*>/, (tag) =>
    /\sandroid:theme="[^"]*"/.test(tag)
      ? tag.replace(/\sandroid:theme="[^"]*"/, ` android:theme="@style/${APP_THEME}"`)
      : tag.replace('<application', `<application android:theme="@style/${APP_THEME}"`)
  );
}

/** Writes the resources and the Kotlin object, and sets the manifest's theme. */
export function prepareAndroidAppearance(genDir) {
  const res = join(genDir, 'app/src/main/res');
  for (const [folder, text] of Object.entries(appearanceResources)) {
    mkdirSync(join(res, folder), { recursive: true });
    writeFileSync(join(res, folder, 'dirac_appearance.xml'), text);
  }
  const manifestPath = join(genDir, 'app/src/main/AndroidManifest.xml');
  writeFileSync(manifestPath, withAppTheme(readFileSync(manifestPath, 'utf8')));
  const dir = join(genDir, 'app/src/main/java/chat/dirac/appearance');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'Appearance.kt'), APPEARANCE);
}

/** chat/dirac/appearance/Appearance.kt */
export const APPEARANCE = `package chat.dirac.appearance

import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONException
import org.json.JSONObject

// What the app draws around and before the page, in the page's theme: the
// window behind the webview, the webview's background until the page paints,
// the system bars' icons and, on Android 12 and later, the next start's
// splash. The page says which theme it shows and which it would show under
// the system's light and dark (window.diracAppearance, on the app's own
// origins); the app keeps that for its next start, before the page can say.
// Written by scripts/prepare-android-appearance.mjs.
object Appearance {
  private const val PREFERENCES = "dirac_appearance"
  private const val WHEN_LIGHT = "whenLight"
  private const val WHEN_DARK = "whenDark"

  // The theme the system was told for its splash ("system" for its own).
  private const val SPLASH = "splash"

  // Background.Container in web/folds/src/theme/color.css.ts.
  private val LIGHT_BACKGROUND = Color.parseColor("${LIGHT_BACKGROUND}")
  private val DARK_BACKGROUND = Color.parseColor("${DARK_BACKGROUND}")

  // androidx.activity's own scrims behind three-button navigation.
  private val LIGHT_SCRIM = Color.argb(0xe6, 0xff, 0xff, 0xff)
  private val DARK_SCRIM = Color.argb(0x80, 0x1b, 0x1b, 0x1b)

  private var dark = false

  // Before the activity's own onCreate: edge to edge, with the system bars'
  // icons and the window's background in the theme the page is about to show.
  fun start(activity: ComponentActivity) {
    val preferences = activity.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    val systemDark = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES
    val key = if (systemDark) WHEN_DARK else WHEN_LIGHT
    dark = (preferences.getString(key, null) ?: if (systemDark) "dark" else "light") == "dark"
    apply(activity, null)
  }

  // The webview is created: its background, and the page's word on its theme.
  fun attach(activity: ComponentActivity, webView: WebView, origins: Set<String>) {
    webView.setBackgroundColor(background())
    tellKept(activity, webView, origins)
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewCompat.addWebMessageListener(webView, "diracAppearance", origins) { _, message, _, isMainFrame, _ ->
      val data = message.data
      if (isMainFrame && data != null) {
        try {
          val said = JSONObject(data)
          keep(activity, said.getString(WHEN_LIGHT), said.getString(WHEN_DARK))
          dark = said.getBoolean("dark")
          apply(activity, webView)
        } catch (error: JSONException) {
          android.util.Log.w("Dirac", "the page's appearance is not understood", error)
        }
      }
    }
  }

  // The theme kept, for the page's first paint (web/index.html): the WebView
  // writes the page's storage to disk seconds late, and one whose process
  // ended before that still holds the theme before the last change.
  private fun tellKept(activity: ComponentActivity, webView: WebView, origins: Set<String>) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    val preferences = activity.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    val kept = JSONObject()
      .put(WHEN_LIGHT, preferences.getString(WHEN_LIGHT, null) ?: return)
      .put(WHEN_DARK, preferences.getString(WHEN_DARK, null) ?: return)
    WebViewCompat.addDocumentStartJavaScript(webView, "window.__diracKeptTheme = $kept;", origins)
  }

  fun background(): Int = if (dark) DARK_BACKGROUND else LIGHT_BACKGROUND

  private fun apply(activity: ComponentActivity, webView: WebView?) {
    val isDark: (Resources) -> Boolean = { dark }
    activity.enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT, isDark),
      navigationBarStyle = SystemBarStyle.auto(LIGHT_SCRIM, DARK_SCRIM, isDark)
    )
    activity.window.setBackgroundDrawable(ColorDrawable(background()))
    // Over a call's pictures the page has no ground: its own colors end where they are.
    if (webView != null && !hasUnder(webView)) webView.setBackgroundColor(background())
  }

  private fun hasUnder(webView: WebView) =
    ((webView.parent as? android.view.ViewGroup)?.indexOfChild(webView) ?: 0) > 0

  private fun keep(activity: ComponentActivity, whenLight: String, whenDark: String) {
    val preferences = activity.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    if (preferences.getString(WHEN_LIGHT, null) != whenLight || preferences.getString(WHEN_DARK, null) != whenDark) {
      preferences.edit().putString(WHEN_LIGHT, whenLight).putString(WHEN_DARK, whenDark).apply()
    }
    // The system draws the splash before the app runs, in the system's
    // theme: a theme the user chose is set for it here. Android 10 and 11
    // draw the launch theme instead, which nothing can change from here.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
    val chosen = if (whenLight == whenDark) whenLight else "system"
    if (preferences.getString(SPLASH, null) == chosen) return
    val theme = when (chosen) {
      "light" -> activity.resources.getIdentifier("DiracSplashLight", "style", activity.packageName)
      "dark" -> activity.resources.getIdentifier("DiracSplashDark", "style", activity.packageName)
      else -> Resources.ID_NULL
    }
    activity.splashScreen.setSplashScreenTheme(theme)
    preferences.edit().putString(SPLASH, chosen).apply()
  }
}
`;
