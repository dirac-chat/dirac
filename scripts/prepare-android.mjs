import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAndroidToolchain, versions } from './prepare-android-toolchain.mjs';
import { prepareAndroidBackend } from './prepare-android-backend.mjs';
import { prepareAndroidAppearance } from './prepare-android-appearance.mjs';
import { prepareAndroidFirebase } from './prepare-android-firebase.mjs';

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

// The launcher icon's layers (src-tauri/icons/android); the system splash
// shows it too.
export const adaptiveIcon = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/dirac_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
`;

const launcherColors = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="dirac_launcher_background">#FFFFFF</color>
</resources>
`;

// Shared by Windows local development and the Bash/CI entry points.
// `forTests`: the release build is for the test rig (see
// scripts/prepare-android-debug-push.mjs), whose homeserver is on this machine.
export function prepareAndroid(genDir = join(repoRoot, 'src-tauri/gen/android'), mode = 'all', devUrl = process.env.DIRAC_DEV_URL ?? defaultDevUrl, forTests = process.env.DIRAC_WEBVIEW_INSPECTION === '1') {
  const manifestPath = mode === 'share' ? genDir : join(genDir, 'app/src/main/AndroidManifest.xml');
  if (!['all', 'manifest', 'icons', 'activity', 'share'].includes(mode)) {
    throw new Error(`Unknown preparation mode: ${mode}`);
  }
  if (mode === 'all' || mode === 'manifest') prepareAndroidToolchain(genDir);
  if (mode !== 'activity') {
    let manifest = readFileSync(manifestPath, 'utf8');
    if (mode === 'all' || mode === 'manifest') {
      const xmlDir = join(genDir, 'app/src/main/res/xml');
      const debugXmlDir = join(genDir, 'app/src/debug/res/xml');
      for (const dir of [xmlDir, debugXmlDir]) mkdirSync(dir, { recursive: true });
      // This file takes the place of the one in the certificate verifier's
      // component, whose list of revocation hosts it therefore carries.
      const revocation = revocationHosts()
        .map((host) => `    <domain includeSubdomains="true">${host}</domain>`)
        .join('\n');
      // The dev server, through `adb reverse`: a debug build loads the client
      // from it. A debug build's own file takes the place of the release's.
      const thisDevice = `  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
`;
      const securityConfig = (local) => `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
${local ? thisDevice : ''}  <!-- Certificate revocation lists published over http, which the backend's
       certificate verifier fetches (scripts/android-revocation-hosts.txt). -->
  <domain-config cleartextTrafficPermitted="true">
${revocation}
  </domain-config>
</network-security-config>
`;
      writeFileSync(join(xmlDir, 'network_security_config.xml'), securityConfig(forTests));
      writeFileSync(join(debugXmlDir, 'network_security_config.xml'), securityConfig(true));
      // What the app's file provider can hand another app: the picture a
      // camera takes for a file input of the page (wry's createImageFile),
      // and nothing else.
      writeFileSync(join(xmlDir, 'file_paths.xml'), `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
  <external-files-path name="captures" path="Pictures/" />
</paths>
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
      // Vibrating is the tick of a swipe that answers a message.
      for (const permission of ['CAMERA', 'RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS', 'VIBRATE']) {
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
      // An adaptive icon: the mark on a white field, and the mark in one
      // color for the launcher's themed icons. The framed icon is the plain
      // picture for launchers that take one.
      const res = join(genDir, 'app/src/main/res');
      for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
        const source = join(repoRoot, `src-tauri/icons/android/${density}`);
        const dest = join(res, `mipmap-${density}`);
        mkdirSync(dest, { recursive: true });
        copyFileSync(join(source, 'ic_launcher.png'), join(dest, 'ic_launcher.png'));
        copyFileSync(join(source, 'ic_launcher.png'), join(dest, 'ic_launcher_round.png'));
        for (const layer of ['foreground', 'monochrome']) {
          copyFileSync(join(source, `ic_launcher_${layer}.png`), join(dest, `ic_launcher_${layer}.png`));
        }
      }
      mkdirSync(join(res, 'mipmap-anydpi-v26'), { recursive: true });
      for (const name of ['ic_launcher', 'ic_launcher_round']) {
        writeFileSync(join(res, `mipmap-anydpi-v26/${name}.xml`), adaptiveIcon);
      }
      mkdirSync(join(res, 'values'), { recursive: true });
      writeFileSync(join(res, 'values/dirac_launcher.xml'), launcherColors);
      // The template's own layers, which nothing uses any more.
      for (const layer of ['drawable/ic_launcher_background.xml', 'drawable-v24/ic_launcher_foreground.xml']) {
        rmSync(join(res, layer), { force: true });
      }
    }
    writeFileSync(manifestPath, manifest);
  }
  if (mode === 'all' || mode === 'manifest') prepareAndroidFirebase(genDir);
  if (['all', 'manifest', 'activity'].includes(mode)) prepareMainActivity(genDir, devUrl);
  if (['all', 'manifest', 'activity'].includes(mode)) prepareAndroidAppearance(genDir);
  if (mode === 'all' || mode === 'manifest') prepareAndroidBackend(genDir);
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
  // The app's gate for capture requests, in a package of its own whatever
  // the app's identifier: its native methods are the app's.
  const gateDir = join(javaDir, 'chat/dirac/capture');
  mkdirSync(gateDir, { recursive: true });
  writeFileSync(join(gateDir, 'CaptureGate.kt'), CAPTURE_GATE);
  writeFileSync(join(gateDir, 'CapturePermissions.kt'), CAPTURE_PERMISSIONS);
  writeFileSync(join(gateDir, 'CaptureQueue.kt'), CAPTURE_QUEUE);
  // Its test, run on the build machine's JVM (`gradlew testUniversalDebugUnitTest`).
  const gateTests = join(genDir, 'app/src/test/java/chat/dirac/capture');
  mkdirSync(gateTests, { recursive: true });
  writeFileSync(join(gateTests, 'CaptureQueueTest.kt'), CAPTURE_QUEUE_TEST);
  const pkg = activity.match(/^package [^\r\n]+/m)?.[0];
  if (!pkg) throw new Error('MainActivity package declaration missing');
  const origin = new URL(devUrl).origin;
  const kotlinOrigin = JSON.stringify(origin).replaceAll('$', '\\$');
  const prepared = `${pkg}\n\n${mainActivity.replace('DIRAC_DEV_ORIGIN', () => kotlinOrigin)}`;
  if (activity !== prepared) writeFileSync(activityPath, prepared);
}

/** MainActivity.kt after its package line. */
const mainActivity = `import android.Manifest
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.tauri.sharetarget.OthersContent
import chat.dirac.appearance.Appearance
import chat.dirac.backend.Restart
import chat.dirac.capture.CaptureGate
import chat.dirac.capture.CapturePermissions
import chat.dirac.capture.CaptureQueue
import chat.dirac.notifications.DiracNotifications

class MainActivity : TauriActivity() {
  private val capturePermissions = CapturePermissions(this)
  private var webView: WebView? = null
  private var insetsScript: ScriptHandler? = null
  private var insetsJs: String? = null
  // The page shows something for the user's eyes alone (the Recovery Key).
  private var privateScreen = false
  private val insetOrigins = setOf("http://tauri.localhost", "https://tauri.localhost", DIRAC_DEV_ORIGIN)
  private val insetTypes = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()

  // The page checks the visible surface at dispatch time. At its root,
  // keep the task alive in the background, including for intent launches.
  private val back = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      val page = webView
      if (page == null) {
        moveTaskToBack(true)
        return
      }
      page.evaluateJavascript("window.__diracHandleBack ? window.__diracHandleBack() : null") { result ->
        if (result == "null" && page.canGoBack()) page.goBack()
        else if (result != "true") moveTaskToBack(true)
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // In a process that is being ended (Restart.over), which has carried
    // its intent to a new one: nothing of it runs here. Without the state
    // Tauri would give it the window an activity before it had.
    if (Restart.leaving) {
      super.onCreate(null)
      finish()
      return
    }
    Appearance.start(this)
    onBackPressedDispatcher.addCallback(this, back)
    super.onCreate(savedInstanceState)

    // Edge-to-edge makes adjustResize inert. Pad by the IME inset so the
    // WebView resizes above the keyboard. The system bars and the display
    // cutout are left to the page, which keeps clear of them.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      view.setPadding(0, 0, 0, ime)
      showInsets(insets.getInsets(insetTypes), ime)
      insets
    }
  }

  override fun onWebViewHistoryChanged(webView: WebView) {
    super.onWebViewHistoryChanged(webView)
    insetsJs?.let { webView.evaluateJavascript(it, null) }
  }

  override fun onNewIntent(intent: Intent) {
    // Android can deliver the tap to a restored task before Tauri loads its plugins.
    DiracNotifications.offerTap(intent)
    super.onNewIntent(intent)
  }

  override fun onPostResume() {
    super.onPostResume()
    capturePermissions.resumeRequests()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) capturePermissions.resumeRequests()
  }

  // The WebView's env(safe-area-inset-*) follows the display cutout alone,
  // which leaves the status bar over the page in landscape. The page gets
  // the system bars and the cutout together, in CSS pixels, as the
  // --android-inset-top, -right, -bottom and -left properties of its root
  // element, on every page it loads and whenever they change.
  private fun showInsets(bars: Insets, ime: Int = 0) {
    val density = resources.displayMetrics.density
    val sides = listOf("top" to bars.top, "right" to bars.right, "bottom" to (bars.bottom - ime).coerceAtLeast(0), "left" to bars.left)
    val origins = insetOrigins.joinToString(",") { org.json.JSONObject.quote(it) }
    val js = "(function(){if(window!==top||![\$origins].includes(location.origin))return;" +
      "function apply(){var e=document.documentElement;if(!e)return false;" +
      sides.joinToString("") { (side, px) -> "e.style.setProperty('--android-inset-\$side','\${px / density}px');" } +
      "e.style.setProperty('--android-cutout-bottom-scale','\${if (ime > 0) 0 else 1}');" +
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

  private fun showWebViewUpdate(webView: WebView): Boolean {
    val major = WebView.getCurrentWebViewPackage()?.versionName?.substringBefore('.')?.toIntOrNull()
    // Vite's production bundle targets Chromium 111 or later.
    if (major == null || major >= 111) return false
    webView.settings.javaScriptEnabled = false
    // Wry sets its content view after onWebViewCreate returns.
    webView.post {
      webView.stopLoading()
      val background = Appearance.background()
      val message = TextView(this).apply {
        text = "Update Android System WebView, then reopen Dirac."
        textSize = 18f
        gravity = Gravity.CENTER
        val padding = (24 * resources.displayMetrics.density).toInt()
        setPadding(padding, padding, padding, padding)
        setBackgroundColor(background)
        setTextColor(if (Color.luminance(background) < 0.5f) Color.WHITE else Color.BLACK)
      }
      setContentView(message)
    }
    return true
  }

  // WebView may stay visible to JavaScript even with the screen off.
  // Wake the page directly when it is back, independent of Tauri's IPC.
  override fun onResume() {
    super.onResume()
    webView?.evaluateJavascript("window.dispatchEvent(new Event('dirac-resume'))", null)
    keepFromRecents(leaving = false)
  }

  override fun onPause() {
    super.onPause()
    keepFromRecents(leaving = true)
  }

  // The list of recent apps shows a picture of the window as it was left:
  // none of a private one. Before Android 13 the window is closed to every
  // picture for that, so only while it is left: the user's own screenshot of
  // the page works.
  private fun keepFromRecents(leaving: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      setRecentsScreenshotEnabled(!privateScreen)
    } else {
      val secure = if (privateScreen && leaving) WindowManager.LayoutParams.FLAG_SECURE else 0
      window.setFlags(secure, WindowManager.LayoutParams.FLAG_SECURE)
    }
  }

  // The app decides a capture request before Android's own prompt, whose
  // answer may come after the call or the scanner it was for has ended. The
  // webview's client is set right after this; it is wrapped once it is.
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    // Tauri installs its app plugin's callback before creating the WebView.
    // The dispatcher asks the most recently registered callback first.
    back.remove()
    onBackPressedDispatcher.addCallback(this, back)
    if (showWebViewUpdate(webView)) return
    this.webView = webView
    Appearance.attach(this, webView, insetOrigins)
    insetsJs = null
    showInsets(initialInsets())
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.addWebMessageListener(webView, "diracPrivateScreen", insetOrigins) { _, message, _, mainFrame, _ ->
        if (mainFrame) {
          privateScreen = message.data == "on"
          keepFromRecents(leaving = false)
        }
      }
      // A page that is loaded again, or anew after its process ended, never
      // says that the one before no longer shows it.
      if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
        WebViewCompat.addDocumentStartJavaScript(webView, "if(window===top)window.diracPrivateScreen?.postMessage('off')", insetOrigins)
      }
      WebViewCompat.addWebMessageListener(webView, "__diracCapturePermissions", insetOrigins) {
        _, message, _, mainFrame, reply ->
        if (!mainFrame) return@addWebMessageListener
        val (id, media) = message.data?.split(':', limit = 2)?.takeIf { it.size == 2 }
          ?: return@addWebMessageListener
        if (media == "cancel") {
          capturePermissions.cancel(id)
          return@addWebMessageListener
        }
        val needed = when (media) {
          "audio" -> listOf(Manifest.permission.RECORD_AUDIO)
          "video" -> listOf(Manifest.permission.CAMERA)
          "both" -> listOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA)
          else -> return@addWebMessageListener
        }
        capturePermissions.ask(needed, id) { allowed -> reply.postMessage("$id:$allowed") }
      }
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    webView.post {
      val inner = webView.webChromeClient ?: return@post
      if (inner !is GatedChromeClient) webView.webChromeClient = GatedChromeClient(inner, capturePermissions)
    }
  }
}

// Rechecks the app's capture grant when the WebView asks and after the
// activity answers. The activity also handles prompts from the app's page.
class GatedChromeClient(
  private val inner: WebChromeClient,
  private val permissions: CapturePermissions
) : WebChromeClient() {
  private val queue = CaptureQueue(NativeGate, object : CaptureQueue.Webview<PermissionRequest> {
    override fun allows(resources: Array<String>): Boolean = allowedByAndroid(resources)

    override fun ask(request: PermissionRequest, answer: (Array<String>?) -> Unit) {
      val resources = request.resources
      val needed = resources.mapNotNull(::androidPermission)
      if (needed.size != resources.size) {
        answer(null)
        return
      }
      permissions.ask(needed, request) { allowed -> answer(if (allowed) resources else null) }
    }

    override fun grant(request: PermissionRequest, resources: Array<String>) = request.grant(resources)

    override fun deny(request: PermissionRequest) = request.deny()

    override fun canceled(request: PermissionRequest) {
      permissions.cancel(request)
      inner.onPermissionRequestCanceled(request)
    }
  })

  override fun onPermissionRequest(request: PermissionRequest) {
    val captures = request.resources.any {
      it == PermissionRequest.RESOURCE_AUDIO_CAPTURE || it == PermissionRequest.RESOURCE_VIDEO_CAPTURE
    }
    if (!captures) {
      inner.onPermissionRequest(request)
      return
    }
    queue.request(request, request.origin.toString(), request.resources)
  }

  override fun onPermissionRequestCanceled(request: PermissionRequest) = queue.canceled(request)

  // Whether Android lets the app capture each of \`resources\` now.
  private fun allowedByAndroid(resources: Array<String>): Boolean =
    resources.all { androidPermission(it)?.let(permissions::has) == true }

  private fun androidPermission(resource: String): String? = when (resource) {
    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
    else -> null
  }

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
  ): Boolean = inner.onShowFileChooser(
    webView,
    // What is picked goes by the rule for what is shared: another app's
    // content goes on to the page, and with it the rest of a selection. So
    // does the picture of a camera the page asked for.
    { picked ->
      val (others, notOthers) = OthersContent.sort(webView.context, picked.orEmpty().filterNotNull(), fileChooserParams.isCaptureEnabled)
      if (notOthers.isNotEmpty()) {
        Toast.makeText(webView.context, "Not added: Dirac can't read this file from that app.", Toast.LENGTH_LONG).show()
      }
      filePathCallback.onReceiveValue(others.toTypedArray().takeIf { it.isNotEmpty() })
    },
    fileChooserParams
  )

  override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean =
    inner.onConsoleMessage(consoleMessage)

  override fun onReceivedTitle(view: WebView, title: String) = inner.onReceivedTitle(view, title)
}

// The app's answers, through its native methods.
private object NativeGate : CaptureQueue.Gate {
  override fun ask(origin: String, resources: Array<String>): Long = CaptureGate.ask(origin, resources)

  override fun live(token: Long, resources: Array<String>): Boolean = CaptureGate.live(token, resources)

  override fun forget(token: Long) = CaptureGate.forget(token)
}
`;

/** The app's answers to a capture request (src-tauri/src/media_permission.rs). */
export const CAPTURE_GATE = `package chat.dirac.capture

// The app's answers to a capture request of the webview: when it comes (a
// token, or 0 when it is refused) and right before it is granted (whether
// what it came under is still open). Implemented in the app's own library
// (src-tauri/src/media_permission.rs).
object CaptureGate {
  @JvmStatic external fun ask(origin: String, resources: Array<String>): Long

  @JvmStatic external fun live(token: Long, resources: Array<String>): Boolean

  @JvmStatic external fun forget(token: Long)
}
`;

/** Runtime permission requests for both the app and its WebView. */
const CAPTURE_PERMISSIONS = `package chat.dirac.capture

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.Lifecycle

class CapturePermissions(private val activity: AppCompatActivity) {
  private class Request(val needed: List<String>, val owner: Any, val answer: (Boolean) -> Unit) {
    var canceled = false
  }

  private val waiting = ArrayDeque<Request>()
  private var current: Request? = null
  private var rationale = emptyList<String>()
  private var blocked = emptyList<String>()
  private var settingsDialog: AlertDialog? = null
  private val preferences by lazy { activity.getSharedPreferences("capture-permissions", 0) }
  private val launcher = activity.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
    val request = current ?: return@registerForActivityResult
    val missing = request.needed.filterNot(::has)
    val saved = preferences.edit()
    request.needed.filter(::has).forEach { saved.remove(it) }
    // A real denial with another prompt available leaves the rationale true.
    // A dismissal leaves it unchanged. Only a transition from true to false
    // tells us Android now expects the user to go to Settings.
    val fixed = missing.filter {
      !activity.shouldShowRequestPermissionRationale(it) && (it in rationale || preferences.getBoolean(it, false))
    }
    fixed.forEach { saved.putBoolean(it, true) }
    saved.apply()
    if (!request.canceled) blocked = fixed
    current = null
    request.answer(missing.isEmpty())
    resumeRequests()
  }

  fun has(permission: String): Boolean =
    activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

  fun ask(needed: List<String>, owner: Any, answer: (Boolean) -> Unit) {
    val granted = needed.filter(::has)
    if (granted.isNotEmpty()) preferences.edit().apply { granted.forEach { remove(it) } }.apply()
    if (needed.size == granted.size) {
      answer(true)
      return
    }
    waiting.addLast(Request(needed, owner, answer))
    resumeRequests()
  }

  fun cancel(owner: Any) {
    current?.takeIf { it.owner == owner }?.canceled = true
    waiting.firstOrNull { it.owner == owner }?.let {
      waiting.remove(it)
      it.answer(false)
    }
  }

  fun resumeRequests() {
    // The WebView and ActivityResult callbacks are on the UI thread. Post so
    // a previous permission result and its window can finish before we ask.
    activity.window.decorView.post { next() }
  }

  private fun next() {
    if (current != null || settingsDialog != null || activity.isFinishing ||
      !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) || !activity.hasWindowFocus()) return
    if (blocked.isNotEmpty()) {
      val media = when {
        blocked.size > 1 -> "The microphone and camera for Dirac are"
        blocked.single() == Manifest.permission.CAMERA -> "The camera for Dirac is"
        else -> "The microphone for Dirac is"
      }
      blocked = emptyList()
      settingsDialog = AlertDialog.Builder(activity)
        .setMessage("$media turned off in Android's settings.")
        .setPositiveButton("Open Settings") { _, _ ->
          activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null)))
        }
        .setNegativeButton(android.R.string.cancel, null)
        .setOnDismissListener {
          settingsDialog = null
          resumeRequests()
        }
        .show()
      return
    }
    val request = waiting.removeFirstOrNull() ?: return
    val missing = request.needed.filterNot(::has)
    if (missing.isEmpty()) {
      request.answer(true)
      resumeRequests()
      return
    }
    current = request
    rationale = missing.filter(activity::shouldShowRequestPermissionRationale)
    launcher.launch(missing.toTypedArray())
  }
}
`;

/**
 * The WebView's capture requests between the app and the activity
 * (MainActivity's GatedChromeClient). Plain Kotlin, so that its test runs
 * without Android.
 */
export const CAPTURE_QUEUE = `package chat.dirac.capture

// Asks the app when a capture request comes, and again right before it is
// granted, at either of the activity's answers (at once, or once
// Android has answered its own prompt): it is granted only if the call frame
// or scanner it came under is still open in the same page
// (src-tauri/src/media_permission.rs), and only what Android itself allows
// the app now. The app's token for the request is kept for that request
// alone; a request the webview canceled is never granted, and each is
// answered once. Requests go to the activity one by one so that a later
// request cannot consume the result of an earlier one.
class CaptureQueue<R : Any>(private val gate: Gate, private val webview: Webview<R>) {
  // The app's answers (CaptureGate).
  interface Gate {
    fun ask(origin: String, resources: Array<String>): Long

    fun live(token: Long, resources: Array<String>): Boolean

    fun forget(token: Long)
  }

  // The webview and its client.
  interface Webview<R> {
    // Whether Android lets the app capture each of \`resources\` now.
    fun allows(resources: Array<String>): Boolean

    // Hands \`request\` to the webview's client, which answers through
    // \`answer\`: what it grants, or null when it denies.
    fun ask(request: R, answer: (Array<String>?) -> Unit)

    fun grant(request: R, resources: Array<String>)

    fun deny(request: R)

    // Tells the webview's client that \`request\` was canceled.
    fun canceled(request: R)
  }

  private val tokens = HashMap<R, Long>()
  private val waiting = ArrayDeque<R>()
  private var current: R? = null

  fun request(request: R, origin: String, resources: Array<String>) {
    val token = gate.ask(origin, resources)
    if (token == 0L) {
      webview.deny(request)
      return
    }
    tokens[request] = token
    waiting.addLast(request)
    next()
  }

  private fun next() {
    if (current != null) return
    val request = waiting.removeFirstOrNull() ?: return
    current = request
    var answered = false
    webview.ask(request) { granted ->
      if (!answered) {
        answered = true
        val held = tokens.remove(request)
        if (held != null) {
          if (granted != null && granted.isNotEmpty() && webview.allows(granted) && gate.live(held, granted)) {
            webview.grant(request, granted)
          } else {
            gate.forget(held)
            webview.deny(request)
          }
        }
        current = null
        next()
      }
    }
  }

  // A request waiting for its turn goes; one with the webview's client is
  // answered by it, and then given nothing.
  fun canceled(request: R) {
    tokens.remove(request)?.let { gate.forget(it) }
    if (waiting.remove(request)) return
    webview.canceled(request)
  }
}
`;

/** CaptureQueue's test, on the JVM. */
export const CAPTURE_QUEUE_TEST = `package chat.dirac.capture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CaptureQueueTest {
  private val camera = arrayOf("android.webkit.resource.VIDEO_CAPTURE")
  private val mic = arrayOf("android.webkit.resource.AUDIO_CAPTURE")

  // The app: a token per request, live until forgotten or closed.
  private class FakeGate : CaptureQueue.Gate {
    var next = 1L
    val live = HashSet<Long>()
    val forgotten = ArrayList<Long>()
    val checked = ArrayList<Long>()

    override fun ask(origin: String, resources: Array<String>): Long = next++.also { live.add(it) }

    override fun live(token: Long, resources: Array<String>): Boolean {
      checked.add(token)
      return token in live
    }

    override fun forget(token: Long) {
      forgotten.add(token)
      live.remove(token)
    }
  }

  // The webview: what reached its client, and every answer each request got.
  private class FakeWebview : CaptureQueue.Webview<String> {
    var androidAllows = true
    val asked = ArrayList<String>()
    val answers = HashMap<String, (Array<String>?) -> Unit>()
    val results = ArrayList<String>()
    val cancelled = ArrayList<String>()

    override fun allows(resources: Array<String>): Boolean = androidAllows

    override fun ask(request: String, answer: (Array<String>?) -> Unit) {
      asked.add(request)
      answers[request] = answer
    }

    override fun grant(request: String, resources: Array<String>) {
      results.add("$request granted \${resources.joinToString()}")
    }

    override fun deny(request: String) {
      results.add("$request denied")
    }

    override fun canceled(request: String) {
      cancelled.add(request)
    }
  }

  private fun queue(): Triple<CaptureQueue<String>, FakeGate, FakeWebview> {
    val gate = FakeGate()
    val webview = FakeWebview()
    return Triple(CaptureQueue(gate, webview), gate, webview)
  }

  @Test
  fun aCancelledRequestKeepsItsTurnUntilAnsweredAndIsGivenNothing() {
    val (queue, gate, webview) = queue()
    queue.request("A", "https://app", camera)
    queue.request("B", "https://app", mic)
    queue.request("C", "https://app", camera)
    assertEquals(listOf("A"), webview.asked)
    queue.canceled("A")
    assertEquals(listOf("A"), webview.cancelled)
    assertEquals(listOf(1L), gate.forgotten)
    // B waits for the prompt A still holds.
    assertEquals(listOf("A"), webview.asked)
    // A's late Allow grants nothing, and B starts once.
    webview.answers.getValue("A")(camera)
    assertEquals(listOf<String>(), webview.results)
    assertEquals(listOf("A", "B"), webview.asked)
    // A second answer for A changes nothing: C still waits for B's prompt.
    webview.answers.getValue("A")(camera)
    assertEquals(listOf("A", "B"), webview.asked)
    assertEquals(listOf<String>(), webview.results)
    // Only B's own answer reaches B, and then C starts.
    webview.answers.getValue("B")(mic)
    assertEquals(listOf("B granted \${mic[0]}"), webview.results)
    assertEquals(listOf(2L), gate.checked)
    assertEquals(listOf("A", "B", "C"), webview.asked)
  }

  @Test
  fun aRequestIsAnsweredOnceThoughTheClientAnswersTwice() {
    val (queue, _, webview) = queue()
    queue.request("A", "https://app", camera)
    webview.answers.getValue("A")(camera)
    webview.answers.getValue("A")(camera)
    webview.answers.getValue("A")(null)
    assertEquals(listOf("A granted \${camera[0]}"), webview.results)
  }

  @Test
  fun aRequestCancelledWhileWaitingNeverReachesTheClient() {
    val (queue, gate, webview) = queue()
    queue.request("A", "https://app", camera)
    queue.request("B", "https://app", mic)
    queue.canceled("B")
    assertEquals(listOf<String>(), webview.cancelled)
    assertEquals(listOf(2L), gate.forgotten)
    webview.answers.getValue("A")(camera)
    assertEquals(listOf("A"), webview.asked)
    assertEquals(listOf("A granted \${camera[0]}"), webview.results)
  }

  @Test
  fun anAllowAndroidDoesNotBackIsADenial() {
    val (queue, gate, webview) = queue()
    webview.androidAllows = false
    queue.request("A", "https://app", camera)
    webview.answers.getValue("A")(camera)
    assertEquals(listOf("A denied"), webview.results)
    assertEquals(listOf(1L), gate.forgotten)
  }

  @Test
  fun aRequestWhoseCallOrScannerEndedDuringThePromptIsDenied() {
    val (queue, gate, webview) = queue()
    queue.request("A", "https://app", camera)
    // Hang Up, the scanner closed or the page left: the app forgets it.
    gate.live.clear()
    webview.answers.getValue("A")(camera)
    assertEquals(listOf("A denied"), webview.results)
  }

  @Test
  fun aRequestTheAppRefusesIsDeniedWithoutAPrompt() {
    val gate = object : CaptureQueue.Gate {
      override fun ask(origin: String, resources: Array<String>): Long = 0L

      override fun live(token: Long, resources: Array<String>): Boolean = true

      override fun forget(token: Long) {}
    }
    val webview = FakeWebview()
    CaptureQueue(gate, webview).request("A", "https://app", camera)
    assertEquals(listOf<String>(), webview.asked)
    assertEquals(listOf("A denied"), webview.results)
  }

  @Test
  fun aLiveAllowedRequestIsGrantedWhatTheClientGrantedOnly() {
    val (queue, gate, webview) = queue()
    queue.request("A", "https://app", camera + mic)
    webview.answers.getValue("A")(mic)
    assertEquals(listOf("A granted \${mic[0]}"), webview.results)
    assertEquals(listOf(1L), gate.checked)
    assertTrue(gate.forgotten.isEmpty())
  }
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
