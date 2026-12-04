import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAndroidToolchain, versions } from './prepare-android-toolchain.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultDevUrl = JSON.parse(readFileSync(join(repoRoot, 'src-tauri/tauri.conf.json'), 'utf8'))
  .build.devUrl;

const verifierCrate = 'rustls-platform-verifier-android';

/** The version of `name` that a Cargo.lock pins. */
export function lockedVersion(lock, name) {
  const found = lock.match(new RegExp(`^name = "${name}"\\r?\\nversion = "([^"]+)"`, 'm'));
  if (!found) throw new Error(`${name} missing from Cargo.lock`);
  return found[1];
}

/**
 * The hosts in android-revocation-hosts.txt, which must be the list of the
 * verifier component that src-tauri/Cargo.lock pins.
 */
export function revocationHosts(lock = readFileSync(join(repoRoot, 'src-tauri/Cargo.lock'), 'utf8')) {
  const text = readFileSync(join(repoRoot, 'scripts/android-revocation-hosts.txt'), 'utf8');
  const listed = text.match(new RegExp(`^# ${verifierCrate} (\\S+)$`, 'm'))?.[1];
  const locked = lockedVersion(lock, verifierCrate);
  if (listed !== locked) {
    throw new Error(`scripts/android-revocation-hosts.txt is for ${verifierCrate} ${listed}; Cargo.lock has ${locked}: take the list from that version`);
  }
  return text.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
}

// The backend checks HTTPS certificates with rustls-platform-verifier, which
// on Android hands them to the system's verifier through a Kotlin component
// published in the crate's own Maven archive (its README, "Android"). Gradle
// takes the version from Cargo.lock, so the two cannot drift apart.
const verifierGradle = `
// rustls-platform-verifier's Kotlin component (scripts/prepare-android.mjs):
// the backend's HTTPS certificate checks run through it.
repositories {
    maven {
        url = uri("https://github.com/rustls/rustls-platform-verifier/raw/maven-archive/android-release-support/maven/")
        content { includeGroup("org.rustls") }
    }
}
val rustlsPlatformVerifierVersion = providers.fileContents(layout.projectDirectory.file("../../../Cargo.lock")).asText.map { lock ->
    Regex("""(?m)^name = "${verifierCrate}"\\r?\\nversion = "([^"]+)"""").find(lock)?.groupValues?.get(1)
        ?: throw GradleException("${verifierCrate} missing from src-tauri/Cargo.lock")
}
dependencies {
    implementation("org.rustls:rustls-platform-verifier:\${rustlsPlatformVerifierVersion.get()}")
}
`;

// R8 cannot see that Rust calls the component over JNI (the crate's README,
// "Proguard"); the release build reads every .pro file in app/.
const verifierRules = `# rustls-platform-verifier's Kotlin component, called from Rust over JNI only
# (scripts/prepare-android.mjs).
-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }
`;

// Shared by Windows local development and the Bash/CI entry points.
export function prepareAndroid(genDir = join(repoRoot, 'src-tauri/gen/android'), mode = 'all', devUrl = process.env.DIRAC_DEV_URL ?? defaultDevUrl) {
  const manifestPath = mode === 'share' ? genDir : join(genDir, 'app/src/main/AndroidManifest.xml');
  if (!['all', 'manifest', 'icons', 'activity', 'share'].includes(mode)) {
    throw new Error(`Unknown preparation mode: ${mode}`);
  }
  if (mode === 'all' || mode === 'manifest') prepareAndroidToolchain(genDir);
  if (mode !== 'activity') {
    let manifest = readFileSync(manifestPath, 'utf8');
    if (mode === 'all' || mode === 'manifest') {
      const xmlDir = join(genDir, 'app/src/main/res/xml');
      mkdirSync(xmlDir, { recursive: true });
      // This file takes the place of the one in the certificate verifier's
      // component, whose list of revocation hosts it therefore carries.
      const revocation = revocationHosts()
        .map((host) => `    <domain includeSubdomains="true">${host}</domain>`)
        .join('\n');
      writeFileSync(join(xmlDir, 'network_security_config.xml'), `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
  <!-- Certificate revocation lists published over http, which the backend's
       certificate verifier fetches (scripts/android-revocation-hosts.txt). -->
  <domain-config cleartextTrafficPermitted="true">
${revocation}
  </domain-config>
</network-security-config>
`);
      const appGradle = join(genDir, 'app/build.gradle.kts');
      const gradle = readFileSync(appGradle, 'utf8');
      if (!gradle.includes('org.rustls:rustls-platform-verifier')) {
        writeFileSync(appGradle, `${gradle.trimEnd()}\n${verifierGradle}`);
      }
      writeFileSync(join(genDir, 'app/proguard-rustls.pro'), verifierRules);
      if (!manifest.includes('android:networkSecurityConfig=')) {
        if (!manifest.includes('<application')) throw new Error('Android application element missing');
        manifest = manifest.replace('<application', '<application android:networkSecurityConfig="@xml/network_security_config"');
      }
      // The app's data holds every account's session and encryption keys:
      // neither a backup to the cloud nor a move to a new phone may copy it.
      // A copy would sign in as the same device elsewhere, with its keys.
      // allowBackup covers backups, the rules (Android 12 and later) also
      // the transfer from device to device, which allowBackup does not stop.
      // Every domain the rules know, device-protected storage included.
      const everything = [
        'root',
        'file',
        'database',
        'sharedpref',
        'external',
        'device_root',
        'device_file',
        'device_database',
        'device_sharedpref',
      ]
        .map((domain) => `    <exclude domain="${domain}" path="." />`)
        .join('\n');
      writeFileSync(join(xmlDir, 'data_extraction_rules.xml'), `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${everything}
  </cloud-backup>
  <device-transfer>
${everything}
  </device-transfer>
</data-extraction-rules>
`);
      // These replace whatever the template says: a value it gives that
      // allows a backup is not kept.
      for (const [name, value] of [
        ['allowBackup', 'false'],
        ['fullBackupContent', 'false'],
        ['dataExtractionRules', '@xml/data_extraction_rules'],
      ]) {
        manifest = manifest.replace(/<application\b[^>]*>/, (tag) => {
          const given = new RegExp(`\\sandroid:${name}="[^"]*"`);
          return given.test(tag)
            ? tag.replace(given, ` android:${name}="${value}"`)
            : tag.replace('<application', `<application android:${name}="${value}"`);
        });
      }
      if (!manifest.includes('android.permission.ACCESS_NETWORK_STATE')) {
        manifest = manifest.replace('</manifest>', '    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />\n</manifest>');
      }
      // Calls use the microphone and the camera, and the camera also scans
      // the QR code another device shows to verify it. The webview asks for
      // each only when a page wants it, and only for what is declared here;
      // a device without a camera or a microphone still installs the app.
      for (const permission of ['CAMERA', 'RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS']) {
        if (!manifest.includes(`android.permission.${permission}"`)) {
          manifest = manifest.replace('</manifest>', `    <uses-permission android:name="android.permission.${permission}" />\n</manifest>`);
        }
      }
      for (const feature of ['camera', 'microphone']) {
        if (!manifest.includes(`android.hardware.${feature}"`)) {
          manifest = manifest.replace('</manifest>', `    <uses-feature android:name="android.hardware.${feature}" android:required="false" />\n</manifest>`);
        }
      }
    }
    if (['all', 'manifest', 'share'].includes(mode)) {
      let found = false;
      manifest = manifest.replace(/<activity\b[\s\S]*?<\/activity>/g, (activity) => {
        if (!/android:name="(?:[^"\s]*\.)?MainActivity"/.test(activity)) return activity;
        found = true;
        if (mode !== 'share' && !activity.includes('android:windowSoftInputMode=')) {
          activity = activity.replace('<activity', '<activity android:windowSoftInputMode="adjustResize"');
        }
        for (const action of ['SEND', 'SEND_MULTIPLE']) {
          if (activity.includes(`android.intent.action.${action}"`)) continue;
          activity = activity.replace('</activity>', `    <intent-filter>
                <action android:name="android.intent.action.${action}" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="*/*" />
            </intent-filter>
        </activity>`);
        }
        return activity;
      });
      if (!found) throw new Error('MainActivity missing from Android manifest');
    }
    if (mode === 'all' || mode === 'icons') {
      if (!manifest.includes('android:roundIcon=')) {
        if (!manifest.includes('android:icon="@mipmap/ic_launcher"')) throw new Error('Launcher icon reference missing');
        manifest = manifest.replace('android:icon="@mipmap/ic_launcher"', 'android:icon="@mipmap/ic_launcher"\n        android:roundIcon="@mipmap/ic_launcher_round"');
      }
      for (const [density, size] of Object.entries({ mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
        const source = join(repoRoot, `web/public/res/android/android-chrome-${size}x${size}.png`);
        const dest = join(genDir, `app/src/main/res/mipmap-${density}`);
        mkdirSync(dest, { recursive: true });
        for (const name of ['ic_launcher', 'ic_launcher_round', 'ic_launcher_foreground']) {
          copyFileSync(source, join(dest, `${name}.png`));
        }
      }
    }
    writeFileSync(manifestPath, manifest);
  }
  if (['all', 'manifest', 'activity'].includes(mode)) prepareMainActivity(genDir, devUrl);
}

// MainActivity
//
// The whole activity is this script's, so it is written as a whole over
// Tauri's template, or over what an earlier version of this script wrote.
// Everything about it stays in this block.

function prepareMainActivity(genDir, devUrl) {
  const javaDir = join(genDir, 'app/src/main/java');
  const activities = readdirSync(javaDir, { recursive: true }).filter((path) => /(^|[\\/])MainActivity\.kt$/.test(path));
  if (activities.length !== 1) throw new Error(`Expected one MainActivity.kt, found ${activities.length}`);
  const activityPath = join(javaDir, activities[0]);
  const activity = readFileSync(activityPath, 'utf8');
  const pkg = activity.match(/^package [^\r\n]+/m)?.[0];
  if (!pkg) throw new Error('MainActivity package declaration missing');
  const origin = new URL(devUrl).origin;
  const kotlinOrigin = JSON.stringify(origin).replaceAll('$', '\\$');
  const prepared = `${pkg}\n\n${mainActivity.replace('DIRAC_DEV_ORIGIN', () => kotlinOrigin)}`;
  if (activity !== prepared) writeFileSync(activityPath, prepared);
}

/** MainActivity.kt after its package line. */
const mainActivity = `import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var insetsScript: ScriptHandler? = null
  private var insetsJs: String? = null
  private val insetOrigins = setOf("http://tauri.localhost", "https://tauri.localhost", DIRAC_DEV_ORIGIN)
  private val insetTypes = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
  private var tauriBackDropped = false

  // Back goes back in the page's history only while the page has somewhere
  // to go back to in the app, as it says on every change of its history
  // (window.__diracBackInApp). An entry the page did not make, such as one
  // left from before its first redirect, is not somewhere to go back to.
  private val inApp = object : OnBackPressedCallback(false) {
    override fun handleOnBackPressed() {
      webView?.goBack()
    }
  }

  // Otherwise Back puts the app in the background, as Home does, instead of
  // closing it. Closing ends the process, which loses what the page stored
  // just before and takes along the app when it is opened again too soon.
  // The system's own Back closes the activity of a task that was not
  // started from the launcher, so this stays on, and the predictive back
  // gesture cannot show the way home.
  private val leave = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      moveTaskToBack(true)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    onBackPressedDispatcher.addCallback(this, leave)
    super.onCreate(savedInstanceState)

    // Edge-to-edge makes adjustResize inert. Pad by the IME inset so the
    // WebView resizes above the keyboard. The system bars and the display
    // cutout are left to the page, which keeps clear of them.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      view.setPadding(0, 0, 0, ime)
      showInsets(insets.getInsets(insetTypes))
      insets
    }
  }

  override fun onWebViewHistoryChanged(webView: WebView) {
    super.onWebViewHistoryChanged(webView)
    dropTauriBack()
    insetsJs?.let { webView.evaluateJavascript(it, null) }
    webView.evaluateJavascript("window.__diracBackInApp ? window.__diracBackInApp() : null") { result ->
      inApp.isEnabled = if (result == "true" || result == "false") result == "true" else webView.canGoBack()
    }
  }

  // Tauri's app plugin adds a Back handler that goes back in the WebView's
  // history whenever there is any. It has no switch, so it is found among
  // the dispatcher's callbacks and removed. Should that fail, it stays and
  // hands Back on to leave when there is none.
  private fun dropTauriBack() {
    if (tauriBackDropped) return
    try {
      val dispatcher = onBackPressedDispatcher
      for (field in dispatcher.javaClass.declaredFields) {
        field.isAccessible = true
        val callbacks = (field.get(dispatcher) as? Iterable<*>)?.filterIsInstance<OnBackPressedCallback>() ?: continue
        val tauri = callbacks.filter { it.javaClass.name.startsWith("app.tauri.") }
        if (tauri.isEmpty()) continue
        tauri.forEach { it.remove() }
        tauriBackDropped = true
        return
      }
    } catch (error: Exception) {
      android.util.Log.w("Dirac", "Tauri's Back handler stays", error)
    }
  }

  // The WebView's env(safe-area-inset-*) follows the display cutout alone,
  // which leaves the status bar over the page in landscape. The page gets
  // the system bars and the cutout together, in CSS pixels, as the
  // --android-inset-top, -right, -bottom and -left properties of its root
  // element, on every page it loads and whenever they change.
  private fun showInsets(bars: Insets) {
    val density = resources.displayMetrics.density
    val sides = listOf("top" to bars.top, "right" to bars.right, "bottom" to bars.bottom, "left" to bars.left)
    val origins = insetOrigins.joinToString(",") { org.json.JSONObject.quote(it) }
    val js = "(function(){if(window!==top||![\$origins].includes(location.origin))return;" +
      "function apply(){var e=document.documentElement;if(!e)return false;" +
      sides.joinToString("") { (side, px) -> "e.style.setProperty('--android-inset-\$side','\${px / density}px');" } +
      "return true;}if(!apply()){var observer=new MutationObserver(function(){" +
      "if(apply())observer.disconnect();});observer.observe(document,{childList:true});}})();"
    val updated = js != insetsJs
    insetsJs = js
    webView?.let { view ->
      if (updated && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
        insetsScript?.remove()
        insetsScript = WebViewCompat.addDocumentStartJavaScript(view, js, insetOrigins)
      }
      view.evaluateJavascript(js, null)
    }
  }

  // The webview is created before the decor view necessarily receives any
  // insets. Window metrics give it the current bars for its first document;
  // the view listener takes over for rotation, keyboards and bar changes.
  private fun initialInsets(): Insets {
    ViewCompat.getRootWindowInsets(window.decorView)?.let { return it.getInsets(insetTypes) }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      return Insets.toCompatInsets(windowManager.currentWindowMetrics.windowInsets.getInsets(
        WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
      ))
    }
    return Insets.NONE
  }

  // The app decides a capture request before Android's own prompt, whose
  // answer may come after the call or the scanner it was for has ended. The
  // webview's client is set right after this; it is wrapped once it is.
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    onBackPressedDispatcher.addCallback(this, inApp)
    dropTauriBack()
    insetsJs = null
    showInsets(initialInsets())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    webView.post {
      val inner = webView.webChromeClient ?: return@post
      if (inner !is RecheckingChromeClient) webView.webChromeClient = RecheckingChromeClient(inner)
    }
  }
}

// Asks the app again, once Android has answered its prompt, before a capture
// request is granted: only what the app still allows then, under the same
// grant of the call or the scanner the request first came under, is granted
// (scripts/prepare-android.mjs, src-tauri/src/media_permission.rs). The
// resources put again are marked first and last with RECHECK, which the app
// knows them by and never grants.
class RecheckingChromeClient(private val inner: WebChromeClient) : WebChromeClient() {
  override fun onPermissionRequest(request: PermissionRequest) {
    inner.onPermissionRequest(object : PermissionRequest() {
      override fun getOrigin(): Uri = request.origin
      override fun getResources(): Array<String> = request.resources
      override fun deny() = request.deny()
      override fun grant(resources: Array<String>) {
        inner.onPermissionRequest(object : PermissionRequest() {
          override fun getOrigin(): Uri = request.origin
          override fun getResources(): Array<String> = arrayOf(RECHECK) + resources + arrayOf(RECHECK)
          override fun deny() = request.deny()
          override fun grant(again: Array<String>) =
            request.grant(again.filter { it != RECHECK }.toTypedArray())
        })
      }
    })
  }

  companion object {
    const val RECHECK = "chat.dirac.recheck"
  }

  override fun onPermissionRequestCanceled(request: PermissionRequest) =
    inner.onPermissionRequestCanceled(request)

  override fun onShowCustomView(view: View, callback: CustomViewCallback) =
    inner.onShowCustomView(view, callback)

  override fun onHideCustomView() = inner.onHideCustomView()

  override fun getDefaultVideoPoster(): Bitmap? = inner.defaultVideoPoster

  override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean =
    inner.onJsAlert(view, url, message, result)

  override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean =
    inner.onJsConfirm(view, url, message, result)

  override fun onJsPrompt(
    view: WebView,
    url: String,
    message: String,
    defaultValue: String,
    result: JsPromptResult
  ): Boolean = inner.onJsPrompt(view, url, message, defaultValue, result)

  override fun onGeolocationPermissionsShowPrompt(
    origin: String,
    callback: GeolocationPermissions.Callback
  ) = inner.onGeolocationPermissionsShowPrompt(origin, callback)

  override fun onShowFileChooser(
    webView: WebView,
    filePathCallback: ValueCallback<Array<Uri>>,
    fileChooserParams: FileChooserParams
  ): Boolean = inner.onShowFileChooser(webView, filePathCallback, fileChooserParams)

  override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean =
    inner.onConsoleMessage(consoleMessage)

  override fun onReceivedTitle(view: WebView, title: String) = inner.onReceivedTitle(view, title)
}
`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    prepareAndroid(process.argv[2], process.argv[3]);
    console.log('Android preparation complete.');
    if (!process.argv[3] || ['all', 'manifest'].includes(process.argv[3])) {
      console.log(`Android tooling: AGP ${versions.agp}, Gradle ${versions.gradle}, Kotlin ${versions.kotlin}`);
    }
  } catch (error) {
    console.error(`prepare-android: ${error.message}`);
    process.exitCode = 1;
  }
}
