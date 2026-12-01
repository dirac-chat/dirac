import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAndroidToolchain, versions } from './prepare-android-toolchain.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Shared by Windows local development and the Bash/CI entry points.
export function prepareAndroid(genDir = join(repoRoot, 'src-tauri/gen/android'), mode = 'all') {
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
      writeFileSync(join(xmlDir, 'network_security_config.xml'), `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
`);
      if (!manifest.includes('android:networkSecurityConfig=')) {
        if (!manifest.includes('<application')) throw new Error('Android application element missing');
        manifest = manifest.replace('<application', '<application android:networkSecurityConfig="@xml/network_security_config"');
      }
      if (!manifest.includes('android.permission.ACCESS_NETWORK_STATE')) {
        manifest = manifest.replace('</manifest>', '    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />\n</manifest>');
      }
      // The camera scans the QR code another device shows to verify it. It
      // is asked for only then, and a device without one installs the app.
      if (!manifest.includes('android.permission.CAMERA')) {
        manifest = manifest.replace('</manifest>', '    <uses-permission android:name="android.permission.CAMERA" />\n</manifest>');
      }
      if (!manifest.includes('android.hardware.camera"')) {
        manifest = manifest.replace('</manifest>', '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n</manifest>');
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
  if (['all', 'manifest', 'activity'].includes(mode)) {
    const javaDir = join(genDir, 'app/src/main/java');
    const activities = readdirSync(javaDir, { recursive: true }).filter((path) => /(^|[\\/])MainActivity\.kt$/.test(path));
    if (activities.length !== 1) throw new Error(`Expected one MainActivity.kt, found ${activities.length}`);
    const activityPath = join(javaDir, activities[0]);
    const activity = readFileSync(activityPath, 'utf8');
    if (!activity.includes('setOnApplyWindowInsetsListener')) {
      const pkg = activity.match(/^package [^\r\n]+/m)?.[0];
      if (!pkg) throw new Error('MainActivity package declaration missing');
      writeFileSync(activityPath, `${pkg}

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // Edge-to-edge makes adjustResize inert. Pad by the IME inset so the
    // WebView resizes above the keyboard (scripts/prepare-android.mjs).
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      view.setPadding(0, 0, 0, ime)
      insets
    }
  }
}
`);
    }
  }
}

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
