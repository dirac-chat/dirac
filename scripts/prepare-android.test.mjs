import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CAPTURE_QUEUE, CAPTURE_QUEUE_TEST, adaptiveIcon, lockedVersion, prepareAndroid, revocationHosts } from './prepare-android.mjs';
import { DIRAC_APPLICATION, DIRAC_BACKEND, DIRAC_BACKEND_RULES, RENEWAL_JOB, RESTART, START_RECEIVER } from './prepare-android-backend.mjs';
import { prepareAndroidToolchain, versions } from './prepare-android-toolchain.mjs';

function fixture(t, identity = 'chat.dirac.dev') {
  const tempRoot = realpathSync(tmpdir());
  const root = mkdtempSync(join(tempRoot, 'dirac-android-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), tempRoot);
    rmSync(root, { recursive: true, force: true });
  });
  const main = join(root, 'app/src/main');
  const java = join(main, 'java', ...identity.split('.'));
  mkdirSync(java, { recursive: true });
  const manifest = join(main, 'AndroidManifest.xml');
  const activity = join(java, 'MainActivity.kt');
  for (const layer of ['drawable/ic_launcher_background.xml', 'drawable-v24/ic_launcher_foreground.xml']) {
    mkdirSync(dirname(join(main, 'res', layer)), { recursive: true });
    writeFileSync(join(main, 'res', layer), '<vector />');
  }
  const tooling = {
    'build.gradle.kts': 'classpath("com.android.tools.build:gradle:8.11.0")\nclasspath("org.jetbrains.kotlin:kotlin-gradle-plugin:1.9.25")\n// local customization\n',
    'buildSrc/build.gradle.kts': 'implementation("com.android.tools.build:gradle:8.11.0")\n',
    'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14.3-bin.zip\n',
    'gradle.properties': 'kotlin.incremental=false\norg.gradle.jvmargs=-Xmx2048m\n',
    'settings.gradle': "include ':app'\napply from: 'tauri.settings.gradle'\n",
    'app/build.gradle.kts': `plugins {\n    id("com.android.application")\n    id("org.jetbrains.kotlin.android")\n}\nandroid {\n    compileSdk = 36\n    namespace = "${identity}"\n    defaultConfig {\n        targetSdk = 36\n    }\n    kotlinOptions {\n        jvmTarget = "1.8"\n    }\n}\n// custom signing configuration\n`,
    'buildSrc/src/main/java/BuildTask.kt': 'open class BuildTask : DefaultTask() {\n fun run() { project.exec { executable("npm") } }\n}\n',
  };
  for (const [relative, text] of Object.entries(tooling)) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text.replaceAll('\n', '\r\n'));
  }
  writeFileSync(join(root, 'app/build.gradle.kts'), `${tooling['app/build.gradle.kts']}apply(from = "tauri.build.gradle.kts")\n`);
  writeFileSync(activity, `package ${identity}\n\nclass MainActivity : TauriActivity() {}\n`);
  writeFileSync(manifest, `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.INTERNET" />
  <application android:icon="@mipmap/ic_launcher">
    <activity android:name=".OtherActivity"><intent-filter><action android:name="OTHER" /></intent-filter></activity>
    <activity android:name=".MainActivity" android:configChanges="orientation" android:launchMode="singleTask">
      <intent-filter><action android:name="android.intent.action.MAIN" /><category android:name="android.intent.category.LAUNCHER" /></intent-filter>
    </activity>
  </application>
</manifest>`.replaceAll('\n', '\r\n'));
  return { root, main, manifest, activity, tooling };
}

for (const identity of ['chat.dirac', 'chat.dirac.dev']) {
  test(`prepares ${identity}, preserves package, and is idempotent with CRLF input`, (t) => {
    const f = fixture(t, identity);
    prepareAndroid(f.root);
    const manifest = readFileSync(f.manifest, 'utf8');
    const activity = readFileSync(f.activity, 'utf8');
    assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
    assert.equal(manifest.match(/android.permission.ACCESS_NETWORK_STATE/g).length, 1);
    for (const permission of ['CAMERA', 'RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS', 'VIBRATE']) {
      assert.equal(manifest.split(`android.permission.${permission}"`).length, 2, permission);
    }
    for (const feature of ['camera', 'microphone']) {
      assert.equal(
        manifest.split(`<uses-feature android:name="android.hardware.${feature}" android:required="false" />`).length,
        2,
        feature
      );
    }
    const main = manifest.match(/<activity[^>]*android:name="\.MainActivity"[\s\S]*?<\/activity>/)[0];
    assert.match(main, /windowSoftInputMode="adjustResize"/);
    for (const action of ['SEND', 'SEND_MULTIPLE']) assert.equal(main.split(`android.intent.action.${action}"`).length, 2);
    assert.ok(activity.startsWith(`package ${identity}\n`));
    assert.match(activity, /view.setPadding\(0, 0, 0, ime\)/);
  assert.match(activity, /showInsets\(insets.getInsets\(insetTypes\), ime\)/);
  assert.match(activity, /bars.bottom - ime/);
  assert.match(activity, /--android-cutout-bottom-scale/);
    // A capture request is asked of the app when it comes, and again with
    // that request's own token right before the WebView receives a grant.
    assert.match(activity, /class GatedChromeClient/);
    assert.match(activity, /webView.webChromeClient = GatedChromeClient\(inner, capturePermissions\)/);
    assert.match(activity, /queue\.request\(request, request\.origin\.toString\(\), request\.resources\)/);
    assert.match(activity, /override fun onPermissionRequestCanceled\(request: PermissionRequest\) = queue\.canceled\(request\)/);
    assert.match(activity, /RESOURCE_VIDEO_CAPTURE -> Manifest\.permission\.CAMERA/);
    assert.match(activity, /RESOURCE_AUDIO_CAPTURE -> Manifest\.permission\.RECORD_AUDIO/);
    assert.match(activity, /addWebMessageListener\(webView, "__diracCapturePermissions", insetOrigins\)/);
    // An answer for each device, never one for both.
    assert.match(activity, /capturePermissions\.ask\(needed, id\) \{[\s\S]*?permission in needed && capturePermissions\.has\(permission\)[\s\S]*?reply\.postMessage\(id \+ ":" \+ given\.joinToString/);
    assert.match(activity, /if \(!mainFrame\) return@addWebMessageListener/);
    // The only grant in the activity is the queue's, and the app's answers
    // are its native methods.
    assert.equal(activity.split('request.grant(').length, 2);
    assert.match(activity, /override fun grant\(request: PermissionRequest, resources: Array<String>\) = request\.grant\(resources\)/);
    for (const method of ['ask', 'live', 'forget']) assert.match(activity, new RegExp(`= CaptureGate\\.${method}\\(`));
    assert.ok(!activity.includes('RECHECK'));
    // The queue, and its test (run with Gradle on the build machine), as
    // this script has them.
    const capture = join(f.root, 'app/src/main/java/chat/dirac/capture');
    assert.equal(readFileSync(join(capture, 'CaptureQueue.kt'), 'utf8'), CAPTURE_QUEUE);
    assert.equal(
      readFileSync(join(f.root, 'app/src/test/java/chat/dirac/capture/CaptureQueueTest.kt'), 'utf8'),
      CAPTURE_QUEUE_TEST
    );
    // The gate's native methods are the app's, by their JNI names.
    const gate = readFileSync(join(f.root, 'app/src/main/java/chat/dirac/capture/CaptureGate.kt'), 'utf8');
    const handler = readFileSync(new URL('../src-tauri/src/media_permission.rs', import.meta.url), 'utf8');
    for (const method of ['ask', 'live', 'forget']) {
      assert.match(gate, new RegExp(`@JvmStatic external fun ${method}\\(`));
      assert.match(handler, new RegExp(`fn Java_chat_dirac_capture_CaptureGate_${method}<`));
    }
    const security = readFileSync(join(f.main, 'res/xml/network_security_config.xml'), 'utf8');
    assert.match(security, />localhost<\/domain>/);
    assert.match(security, />127\.0\.0\.1<\/domain>/);
    assert.ok(!security.includes('base-config'));
    // The certificate verifier's revocation hosts, whose own config this one replaces.
    const hosts = revocationHosts();
    assert.ok(hosts.length > 100);
    for (const host of hosts) assert.ok(security.includes(`<domain includeSubdomains="true">${host}</domain>`), host);
    const rules = readFileSync(join(f.root, 'app/proguard-rustls.pro'), 'utf8');
    assert.match(rules, /^-keep, includedescriptorclasses class org\.rustls\.platformverifier\.\*\* \{ \*; \}$/m);
    const gradle = readFileSync(join(f.root, 'app/build.gradle.kts'), 'utf8');
    assert.equal(gradle.match(/implementation\("org\.rustls:rustls-platform-verifier:/g).length, 1);
    assert.match(gradle, /includeGroup\("org\.rustls"\)/);
    assert.match(gradle, /fileContents\(layout\.projectDirectory\.file\("\.\.\/\.\.\/\.\.\/Cargo\.lock"\)\)/);
    // Sessions and keys leave the phone neither in a backup nor in a move.
    const application = manifest.match(/<application[^>]*>/)[0];
    assert.match(application, /android:allowBackup="false"/);
    assert.match(application, /android:fullBackupContent="false"/);
    assert.match(application, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
    const extraction = readFileSync(join(f.main, 'res/xml/data_extraction_rules.xml'), 'utf8');
    for (const section of ['cloud-backup', 'device-transfer']) {
      const body = extraction.match(new RegExp(`<${section}>([\\s\\S]*?)</${section}>`))[1];
      for (const domain of [
        'root',
        'file',
        'database',
        'sharedpref',
        'external',
        'device_root',
        'device_file',
        'device_database',
        'device_sharedpref',
      ]) {
        assert.match(body, new RegExp(`<exclude domain="${domain}" path="\\." />`), `${section} ${domain}`);
      }
    }
    for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
      const icon = readFileSync(join(f.main, `res/mipmap-${density}/ic_launcher.png`));
      assert.deepEqual(icon.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      assert.deepEqual(readFileSync(join(f.main, `res/mipmap-${density}/ic_launcher_round.png`)), icon);
      for (const layer of ['foreground', 'monochrome']) {
        const png = readFileSync(join(f.main, `res/mipmap-${density}/ic_launcher_${layer}.png`));
        assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        assert.notDeepEqual(png, icon);
      }
    }
    for (const name of ['ic_launcher', 'ic_launcher_round']) {
      assert.equal(readFileSync(join(f.main, `res/mipmap-anydpi-v26/${name}.xml`), 'utf8'), adaptiveIcon);
    }
    assert.match(adaptiveIcon, /<monochrome android:drawable="@mipmap\/ic_launcher_monochrome" \/>/);
    assert.ok(!existsSync(join(f.main, 'res/drawable/ic_launcher_background.xml')));
    assert.ok(!existsSync(join(f.main, 'res/drawable-v24/ic_launcher_foreground.xml')));
    assert.match(
      readFileSync(join(f.main, 'res/values/dirac_launcher.xml'), 'utf8'),
      /<color name="dirac_launcher_background">#FFFFFF<\/color>/
    );
    prepareAndroid(f.root);
    assert.equal(readFileSync(f.manifest, 'utf8'), manifest);
    assert.equal(readFileSync(f.activity, 'utf8'), activity);
    assert.equal(readFileSync(join(f.root, 'app/build.gradle.kts'), 'utf8'), gradle);
  });
}

test('a template that allows backups is overridden, not kept', (t) => {
  const f = fixture(t);
  writeFileSync(
    f.manifest,
    readFileSync(f.manifest, 'utf8').replace(
      '<application android:icon="@mipmap/ic_launcher">',
      '<application android:allowBackup="true" android:icon="@mipmap/ic_launcher" android:fullBackupContent="@xml/backup_rules" android:dataExtractionRules="@xml/other_rules">'
    )
  );
  prepareAndroid(f.root);
  const application = readFileSync(f.manifest, 'utf8').match(/<application[^>]*>/)[0];
  assert.match(application, /android:allowBackup="false"/);
  assert.match(application, /android:fullBackupContent="false"/);
  assert.match(application, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.equal(application.match(/android:allowBackup=/g).length, 1);
  assert.match(application, /android:icon="@mipmap\/ic_launcher"/);
});

test('legacy CI preparation entry points match the Windows preparation', (t) => {
  const windows = fixture(t);
  const linux = fixture(t);
  prepareAndroid(windows.root);
  prepareAndroid(linux.root, 'manifest');
  prepareAndroid(linux.root, 'icons');
  prepareAndroid(linux.manifest, 'share');
  prepareAndroid(linux.root, 'activity');
  assert.equal(readFileSync(linux.manifest, 'utf8'), readFileSync(windows.manifest, 'utf8'));
  assert.equal(readFileSync(linux.activity, 'utf8'), readFileSync(windows.activity, 'utf8'));
  for (const relative of Object.keys(linux.tooling)) {
    assert.equal(readFileSync(join(linux.root, relative), 'utf8'), readFileSync(join(windows.root, relative), 'utf8'));
  }
});

test('upgrades both AGP dependencies and the Rust task, retaining local configuration', (t) => {
  const f = fixture(t);
  const manifest = readFileSync(f.manifest, 'utf8');
  prepareAndroidToolchain(f.root);
  const updated = Object.fromEntries(Object.keys(f.tooling).map((path) => [path, readFileSync(join(f.root, path), 'utf8')]));
  for (const path of ['build.gradle.kts', 'buildSrc/build.gradle.kts']) assert.ok(updated[path].includes(`com.android.tools.build:gradle:${versions.agp}`));
  assert.ok(updated['build.gradle.kts'].includes('// local customization'));
  assert.ok(updated['gradle/wrapper/gradle-wrapper.properties'].includes(`gradle-${versions.gradle}-bin.zip`));
  assert.match(updated['gradle/wrapper/gradle-wrapper.properties'], /distributionSha256Sum=[a-f0-9]{64}/);
  assert.match(updated['buildSrc/src/main/java/BuildTask.kt'], /execOperations.exec/);
  assert.ok(!updated['buildSrc/src/main/java/BuildTask.kt'].includes('project.exec'));
  assert.match(updated['gradle.properties'], /kotlin.incremental=false/);
  assert.ok(!updated['gradle.properties'].includes('android.builtInKotlin=false'));
  assert.ok(!updated['app/build.gradle.kts'].includes('kotlinOptions'));
  assert.ok(!updated['app/build.gradle.kts'].includes('org.jetbrains.kotlin.android'));
  assert.ok(updated['app/build.gradle.kts'].includes('namespace = "chat.dirac.dev"'));
  assert.ok(updated['app/build.gradle.kts'].includes('// custom signing configuration'));
  // A template from before Tauri 2.12 asks for 36.
  assert.deepEqual(updated['app/build.gradle.kts'].match(/(?:compile|target)Sdk = \d+/g), [`compileSdk = ${versions.compileSdk}`, `targetSdk = ${versions.targetSdk}`]);
  assert.ok(updated['app/build.gradle.kts'].includes('apply(from = "tauri-dependencies.gradle")'));
  assert.ok(!updated['app/build.gradle.kts'].includes('apply(from = "tauri.build.gradle.kts")'));
  assert.equal(readFileSync(f.manifest, 'utf8'), manifest);
  prepareAndroidToolchain(f.root);
  for (const [path, content] of Object.entries(updated)) assert.equal(readFileSync(join(f.root, path), 'utf8'), content);
});

test('takes the Tauri 2.12 template, which applies its dependency script through file()', (t) => {
  const f = fixture(t);
  const app = join(f.root, 'app/build.gradle.kts');
  writeFileSync(app, `plugins {\n    id("com.android.application")\n}\nandroid {\n    compileSdk = 37\n    namespace = "chat.dirac.dev"\n    defaultConfig {\n        minSdk = 29\n        targetSdk = 37\n    }\n}\nkotlin {\n    compilerOptions {\n        jvmTarget = JvmTarget.JVM_1_8\n    }\n}\napply(from = file("tauri.build.gradle.kts"))\n`);
  const task = join(f.root, 'buildSrc/src/main/java/BuildTask.kt');
  const abstractTask = 'abstract class BuildTask : DefaultTask() {\n    @get:Inject\n    abstract val execOperations: ExecOperations\n fun run() { execOperations.exec { executable("npm") } }\n}\n';
  writeFileSync(task, abstractTask);
  prepareAndroidToolchain(f.root);
  const updated = readFileSync(app, 'utf8');
  assert.ok(updated.includes('apply(from = "tauri-dependencies.gradle")'));
  assert.ok(!updated.includes('tauri.build.gradle.kts'));
  assert.ok(updated.includes('jvmTarget = JvmTarget.JVM_1_8'));
  assert.deepEqual(updated.match(/(?:compile|target)Sdk = \d+/g), [`compileSdk = ${versions.compileSdk}`, `targetSdk = ${versions.targetSdk}`]);
  assert.ok(updated.includes('minSdk = 29'));
  assert.equal(readFileSync(task, 'utf8'), abstractTask);
  prepareAndroidToolchain(f.root);
  assert.equal(readFileSync(app, 'utf8'), updated);
});

test('release builds strip the native library, with the NDK that built it', (t) => {
  const f = fixture(t);
  const app = join(f.root, 'app/build.gradle.kts');
  // Tauri 2.12's debug build type, whose packaging block is the whole app's.
  const template = readFileSync(app, 'utf8').replace('    defaultConfig {', [
    '    ndkVersion = "26.1.10909125"',
    '    buildTypes {',
    '        getByName("debug") {',
    '            isJniDebuggable = true',
    '            packaging {',
    '                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")',
    '                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")',
    '            }',
    '        }',
    '    }',
    '    defaultConfig {',
  ].join('\r\n'));
  writeFileSync(app, template);
  prepareAndroidToolchain(f.root);
  const updated = readFileSync(app, 'utf8');
  assert.ok(!updated.includes('jniLibs.keepDebugSymbols.add("*/'));
  assert.ok(updated.includes('isJniDebuggable = true'));
  assert.equal(updated.split('keepDebugSymbols').length, 2);
  assert.ok(updated.includes('onVariants(selector().withBuildType("debug")) { variant ->\n        variant.packaging.jniLibs.keepDebugSymbols.add("**/*.so")'));
  assert.deepEqual(updated.match(/ndkVersion = "[^"]*"/g), [`ndkVersion = "${versions.ndk}"`]);
  assert.match(updated, /android \{\r?\n    ndkVersion = /);
  prepareAndroidToolchain(f.root);
  assert.equal(readFileSync(app, 'utf8'), updated);

  // A symbols setting this script does not know stops the build.
  writeFileSync(app, template.replace('isJniDebuggable = true', 'packaging.jniLibs.keepDebugSymbols += "**"'));
  assert.throws(() => prepareAndroidToolchain(f.root), /unrecognized keepDebugSymbols/);
});

test('every Android build uses the NDK that Gradle strips with', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  for (const workflow of ['release', 'test-builds']) {
    assert.ok(read(`.github/workflows/${workflow}.yml`).includes(`      NDK_VERSION: ${versions.ndk}\n`), workflow);
  }
  assert.ok(read('scripts/build-android.ps1').includes(`/ndk/${versions.ndk}"`));
  assert.ok(read('scripts/build-android.sh').includes(`/ndk/${versions.ndk}}"`));
  assert.ok(read('scripts/setup-android.ps1').includes(`'ndk;${versions.ndk}'`));
});

test('Windows Android dev sets the Vite origin before generating its Kotlin bridge', () => {
  const script = readFileSync(new URL('./build-android.ps1', import.meta.url), 'utf8');
  const origin = script.indexOf('$env:DIRAC_DEV_URL = "http://localhost:$Port"');
  const prepare = script.indexOf("Invoke-Native node.exe @('scripts/prepare-android.mjs'");
  assert.ok(origin >= 0 && origin < prepare);
});

// A level other than the one the app uses, so that a change shows.
const other = versions.compileSdk + 1;

test('the SDK levels change only in their declarations, never in a comment', (t) => {
  const f = fixture(t);
  const app = join(f.root, 'app/build.gradle.kts');
  writeFileSync(app, readFileSync(app, 'utf8').replace('compileSdk = 36', `compileSdk = ${other}`).replace('targetSdk = 36', `targetSdk = ${other}`).replace(
    'android {\n',
    `android {\n    // Tauri asks for compileSdk = ${other} and targetSdk = ${other} here.\n    /* compileSdk = ${other} */\n`,
  ));
  prepareAndroidToolchain(f.root);
  const updated = readFileSync(app, 'utf8');
  assert.ok(updated.includes(`// Tauri asks for compileSdk = ${other} and targetSdk = ${other} here.`));
  assert.ok(updated.includes(`/* compileSdk = ${other} */`));
  assert.match(updated, new RegExp(`^ +compileSdk = ${versions.compileSdk}\\r?$`, 'm'));
  assert.match(updated, new RegExp(`^ +targetSdk = ${versions.targetSdk}\\r?$`, 'm'));
});

test('a declaration inside a block comment is neither counted nor changed', (t) => {
  const f = fixture(t);
  const app = join(f.root, 'app/build.gradle.kts');
  const comment = `    /*\n    targetSdk = ${other}\n    compileSdk = ${other}\n    */\n`;
  writeFileSync(app, readFileSync(app, 'utf8').replace('compileSdk = 36', `compileSdk = ${other}`).replace('android {\n', `android {\n${comment}`));
  prepareAndroidToolchain(f.root);
  const updated = readFileSync(app, 'utf8');
  assert.ok(updated.includes(comment), updated);
  assert.match(updated, new RegExp(`^ +compileSdk = ${versions.compileSdk}\\r?$`, 'm'));
  assert.match(updated, new RegExp(`^ +targetSdk = ${versions.targetSdk}\\r?$`, 'm'));
});

for (const [label, change] of [
  ['a second', (text) => text.replace('    targetSdk = 36', '    targetSdk = 36\n    targetSdk = 37')],
  ['no', (text) => text.replace('    targetSdk = 36', '    // targetSdk = 36')],
  ['only a block-commented', (text) => text.replace('    targetSdk = 36', '    /*\n    targetSdk = 36\n    */')],
]) {
  test(`${label} targetSdk declaration fails before changing any tooling files`, (t) => {
    const f = fixture(t);
    const app = join(f.root, 'app/build.gradle.kts');
    writeFileSync(app, change(readFileSync(app, 'utf8')));
    const before = readFileSync(join(f.root, 'build.gradle.kts'), 'utf8');
    assert.throws(() => prepareAndroidToolchain(f.root), /expected one targetSdk declaration/);
    assert.equal(readFileSync(join(f.root, 'build.gradle.kts'), 'utf8'), before);
  });
}

test('a template without the dependency script fails before changing any tooling files', (t) => {
  const f = fixture(t);
  const app = join(f.root, 'app/build.gradle.kts');
  writeFileSync(app, readFileSync(app, 'utf8').replace('apply(from = "tauri.build.gradle.kts")', 'apply(from = deps("tauri.build.gradle.kts"))'));
  const before = readFileSync(join(f.root, 'build.gradle.kts'), 'utf8');
  assert.throws(() => prepareAndroidToolchain(f.root), /app Tauri dependency script missing/);
  assert.equal(readFileSync(join(f.root, 'build.gradle.kts'), 'utf8'), before);
});

test('unrecognized Rust task fails before changing any tooling files', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'buildSrc/src/main/java/BuildTask.kt'), 'unexpected task');
  const before = readFileSync(join(f.root, 'build.gradle.kts'), 'utf8');
  assert.throws(() => prepareAndroidToolchain(f.root), /Unrecognized generated Rust build task/);
  assert.equal(readFileSync(join(f.root, 'build.gradle.kts'), 'utf8'), before);
});

test('fails instead of silently skipping an unexpected activity layout', (t) => {
  const f = fixture(t);
  writeFileSync(f.manifest, readFileSync(f.manifest, 'utf8').replace('.MainActivity', '.RenamedActivity'));
  assert.throws(() => prepareAndroid(f.root), /MainActivity missing/);
});

test('the revocation hosts are those of the verifier component both lock files pin', () => {
  const here = dirname(new URL(import.meta.url).pathname);
  const name = 'rustls-platform-verifier-android';
  for (const lock of ['../src-tauri/Cargo.lock', '../backend/Cargo.lock']) {
    const text = readFileSync(join(here, lock), 'utf8');
    assert.deepEqual(revocationHosts(text), revocationHosts());
    assert.equal(lockedVersion(text, name), lockedVersion(readFileSync(join(here, '../src-tauri/Cargo.lock'), 'utf8'), name));
  }
  const moved = `[[package]]\nname = "${name}"\nversion = "9.9.9"\n`;
  assert.throws(() => revocationHosts(moved), /take the list from that version/);
  assert.throws(() => revocationHosts('[[package]]\nname = "other"\n'), /missing from Cargo\.lock/);
});

// MainActivity

test('MainActivity handles Back, resume, WebView version, notification taps, and insets', (t) => {
  const f = fixture(t);
  prepareAndroid(f.root, 'activity');
  const activity = readFileSync(f.activity, 'utf8');
  // Back at root moves to background instead of finishing, ahead of system default.
  assert.match(activity, /moveTaskToBack\(true\)/);
  const back = activity.match(/private val back = object : OnBackPressedCallback\(true\) \{[\s\S]*?\n  \}\n/)?.[0];
  assert.ok(back, 'the Back handler');
  assert.ok(!back.includes('finish'));
  assert.match(activity, /handleOnBackPressed\(\)[\s\S]*?evaluateJavascript\("window\.__diracHandleBack/);
  const added = activity.indexOf('addCallback(this, back)');
  const created = activity.indexOf('super.onCreate(savedInstanceState)');
  assert.ok(added >= 0 && created >= 0 && added < created);
  assert.match(
    activity,
    /override fun onWebViewCreate\(webView: WebView\) \{[^}]*back\.remove\(\)\s+onBackPressedDispatcher\.addCallback\(this, back\)/
  );
  assert.doesNotMatch(activity, /declaredFields|getDeclaredField/);
  assert.ok(!activity.includes('back.isEnabled'));
  // Wakes the page directly on resume.
  assert.match(activity, /override fun onResume\(\) \{\s+super.onResume\(\)\s+webView\?\.evaluateJavascript\("window.dispatchEvent\(new Event\('dirac-resume'\)/);
  // WebViews below the bundle target get a native update message.
  assert.match(activity, /WebView\.getCurrentWebViewPackage\(\)\?\.versionName/);
  assert.match(activity, /major >= 111\) return false/);
  assert.match(activity, /text = "Update Android System WebView, then reopen Dirac\."/);
  assert.match(activity, /if \(showWebViewUpdate\(webView\)\) return\s+this\.webView = webView/);
  // Retains notification taps delivered before the plugins load.
  assert.match(
    activity,
    /override fun onNewIntent\(intent: Intent\) \{[^}]*return\s*\}[^}]*DiracNotifications\.offerTap\(intent\)\s+super\.onNewIntent\(intent\)/
  );
  // The page gets the system bars and the cutout; the keyboard stays the activity's padding.
  assert.match(activity, /view.setPadding\(0, 0, 0, ime\)/);
  assert.match(activity, /showInsets\(insets.getInsets\(insetTypes\), ime\)/);
  assert.match(activity, /bars.bottom - ime/);
  assert.match(activity, /--android-cutout-bottom-scale/);
  assert.match(activity, /Type\.systemBars\(\) or WindowInsetsCompat\.Type\.displayCutout\(\)/);
  assert.match(activity, /--android-inset-\$side/);
  assert.match(activity, /addDocumentStartJavaScript\(/);
  assert.match(activity, /evaluateJavascript\(js, null\)/);
  assert.match(activity, /override fun onWebViewCreate\(webView: WebView\)/);
});

test('release lint checks platform APIs used by the app and its plugins', (t) => {
  const f = fixture(t);
  prepareAndroidToolchain(f.root);
  const gradle = readFileSync(join(f.root, 'app/build.gradle.kts'), 'utf8');
  assert.match(gradle, /lint \{\s+checkDependencies = true\s+fatal \+= "NewApi"\s+\}/);
  const settings = readFileSync(new URL('./android-gradle-settings.gradle', import.meta.url), 'utf8');
  assert.match(settings, /def apiLint = .*fatal \+= "NewApi"/);
  assert.match(settings, /startsWith\(localPlugins\) && !script\.contains\(apiLint\)/);
  // Before the copies: Gradle configures the build again when a plugin's sources changed.
  assert.match(settings, /providers\.of\(PluginSources\)[\s\S]*\.sync\(todir: destination, overwrite: true\)/);
});

test('MainActivity: seeds the first document and replays insets after navigation', (t) => {
  const f = fixture(t);
  prepareAndroid(f.root, 'activity', 'http://localhost:9081/dev');
  const activity = readFileSync(f.activity, 'utf8');
  assert.match(activity, /setOf\("http:\/\/tauri\.localhost", "https:\/\/tauri\.localhost", "http:\/\/localhost:9081"\)/);
  assert.match(activity, /override fun onWebViewCreate[\s\S]*?showInsets\(initialInsets\(\)\)/);
  assert.match(activity, /override fun onWebViewHistoryChanged[^}]*insetsJs\?\.let \{ webView\.evaluateJavascript/);
  assert.match(activity, /observer\.observe\(document,\{childList:true\}\)/);
});

test('MainActivity: replaces an activity that an earlier version of the script wrote', (t) => {
  const f = fixture(t);
  writeFileSync(
    f.activity,
    'package chat.dirac.dev\r\n\r\nclass MainActivity : TauriActivity() {\r\n  // ViewCompat.setOnApplyWindowInsetsListener(content) { ... }\r\n}\r\n'
  );
  prepareAndroid(f.root);
  const activity = readFileSync(f.activity, 'utf8');
  assert.ok(activity.startsWith('package chat.dirac.dev\n'));
  assert.match(activity, /moveTaskToBack\(true\)/);
  assert.equal(activity.match(/class MainActivity/g).length, 1);
});

test('DiracBackend: written by the script, its native methods are the backend\'s', (t) => {
  const f = fixture(t);
  prepareAndroid(f.root);
  const kotlin = readFileSync(join(f.root, 'app/src/main/java/chat/dirac/backend/DiracBackend.kt'), 'utf8');
  assert.equal(kotlin, DIRAC_BACKEND);
  assert.equal(readFileSync(join(f.root, 'app/proguard-dirac-backend.pro'), 'utf8'), DIRAC_BACKEND_RULES);
  const natives = readFileSync(new URL('../backend/host-tauri/src/android.rs', import.meta.url), 'utf8');
  const externals = [...kotlin.matchAll(/external fun (\w+)\(/g)].map((m) => m[1]);
  assert.deepEqual(externals, ['nativeStart', 'nativeOnScreen', 'nativeCloseRenewals', 'nativeRenewalsEnded', 'nativeTrimMemory', 'nativePush', 'nativeCatchUp', 'nativeSyncBriefly', 'nativeEndBriefSyncs', 'nativeSetPushToken']);
  for (const name of externals) {
    assert.match(natives, new RegExp(`fn Java_chat_dirac_backend_DiracBackend_${name}<`), name);
  }
  // The entry points other lanes call.
  for (const signature of [
    'fun start(context: Context): Boolean',
    'fun setPushToken(context: Context, platform: String, token: String?)',
    'fun syncBriefly(context: Context, tag: String, done: PushDone, budgetMs: Long)',
    'fun endBriefSyncs()',
  ]) {
    assert.ok(kotlin.includes(signature), signature);
  }
  assert.match(kotlin, /fun catchUp\(\s*context: Context,\s*tag: String,\s*rooms: String,\s*done: PushDone\? = null,\s*budgetMs: Long = PUSH_BUDGET_MS\s*\)/);
  assert.match(kotlin, /fun push\(\s*context: Context,\s*tag: String,\s*roomId: String\?,\s*eventId: String\?,\s*unread: Int,\s*highPriority: Boolean,\s*done: PushDone\? = null,\s*budgetMs: Long = PUSH_BUDGET_MS\s*\)/);
  // The shell, and only the shell, can start the backend without a window.
  const manifest = readFileSync(f.manifest, 'utf8');
  assert.equal(
    manifest.split('<receiver android:name="chat.dirac.backend.StartReceiver" android:exported="true" android:permission="android.permission.DUMP" />').length,
    2
  );
  assert.equal(readFileSync(join(f.root, 'app/src/main/java/chat/dirac/backend/StartReceiver.kt'), 'utf8'), START_RECEIVER);
  prepareAndroid(f.root);
  assert.equal(readFileSync(f.manifest, 'utf8'), manifest);
  // The app's own Application class follows its activities.
  assert.match(manifest.match(/<application[^>]*>/)[0], /android:name="chat\.dirac\.backend\.DiracApplication"/);
  assert.equal(readFileSync(join(f.root, 'app/src/main/java/chat/dirac/backend/DiracApplication.kt'), 'utf8'), DIRAC_APPLICATION);
  assert.match(DIRAC_APPLICATION, /registerActivityLifecycleCallbacks\(Activities\)/);
  // Only real memory pressure lets go of kept rooms and media, never the
  // app being hidden or cached (UI_HIDDEN, BACKGROUND): rooms would open
  // cold and a paused video download again after every return.
  assert.match(DIRAC_APPLICATION, /override fun onTrimMemory\(level: Int\)[\s\S]*if \(underPressure\(level\)\) DiracBackend\.trimMemory\(\)/);
  const pressure = DIRAC_APPLICATION.match(/fun underPressure\(level: Int\): Boolean =([\s\S]*?)\n\n|fun underPressure\(level: Int\): Boolean =([\s\S]*)$/);
  assert.ok(pressure, 'onTrimMemory decides by underPressure');
  const rule = pressure[1] ?? pressure[2];
  assert.doesNotMatch(rule, /UI_HIDDEN|TRIM_MEMORY_BACKGROUND/);
  assert.match(rule, /level == ComponentCallbacks2\.TRIM_MEMORY_RUNNING_CRITICAL/);
  assert.match(rule, /level >= ComponentCallbacks2\.TRIM_MEMORY_MODERATE/);
  // A second activity in a process that had one starts over in a new one,
  // through an activity in a process of its own that shows nothing.
  assert.equal(readFileSync(join(f.root, 'app/src/main/java/chat/dirac/backend/Restart.kt'), 'utf8'), RESTART);
  const restart = manifest.match(/<activity android:name="chat\.dirac\.backend\.Restart"[^>]*\/>/)?.[0];
  assert.ok(restart, 'the restart activity');
  assert.match(restart, /android:process=":restart"/);
  assert.match(restart, /android:exported="false"/);
  // What covers it while it waits does not end it, and there is only one.
  assert.doesNotMatch(restart, /noHistory/);
  assert.match(restart, /android:launchMode="singleTask"/);
  // A new restart gets a window of its own, not one an earlier restart left.
  assert.match(RESTART, /val first = !leaving\s*if \(first\) \{[\s\S]*?if \(first\) restart\.addFlags\(Intent\.FLAG_ACTIVITY_CLEAR_TASK\)\s*context\.startActivity\(restart\)/);
  // In the app's theme: its window covers the restart in the app's colors.
  assert.doesNotMatch(restart, /android:theme=/);
  assert.match(DIRAC_APPLICATION, /override fun onActivityPreCreated[\s\S]*Restart\.over\(activity\)/);
  // Off the screen a session renewal under way has a job that holds the
  // process, unless the push worker, which waits for it itself, runs.
  assert.equal(readFileSync(join(f.root, 'app/src/main/java/chat/dirac/backend/RenewalJob.kt'), 'utf8'), RENEWAL_JOB);
  assert.match(manifest, /<service android:name="chat\.dirac\.backend\.RenewalJob" android:exported="false" android:permission="android\.permission\.BIND_JOB_SERVICE" \/>/);
  assert.match(RENEWAL_JOB, /DiracBackend\.renewalsEnded\(BUDGET_MS\) \{ jobFinished\(params, false\) \}\s*return true/);
  // Not internal: Kotlin would name it otherwise, and Rust not find it.
  assert.match(DIRAC_BACKEND, /@JvmStatic\n  fun renewalBegan\(context: Context\) \{\s*if \(works\.get\(\) == 0\) RenewalJob\.hold\(context\)/);
  assert.match(DIRAC_BACKEND_RULES, /^-keep class chat\.dirac\.backend\.DiracBackend \{ \*\*\* renewalBegan\(android\.content\.Context\); \}$/m);
  const worker = readFileSync(new URL('./android-push/DiracPushWork.kt', import.meta.url), 'utf8');
  assert.match(worker, /DiracBackend\.workBegan\(\)[\s\S]*if \(!DiracPushWork\.renewalsEnded\(store\.arrivals, ::remaining\)\) break[\s\S]*finally \{[^}]*DiracBackend\.workEnded\(context\)\s*\}/);
  // The old process stores a session renewal under way before it is ended.
  assert.match(RESTART, /DiracBackend\.closeRenewals\(RENEWAL_BUDGET_MS\)/);
  assert.match(RESTART, /RENEWAL_BUDGET_MS = 130_000L/);
  // ...on a thread of its own, and Restart ends the old process only once
  // that is done (or the old process is gone, or the budget is spent).
  assert.match(RESTART, /Thread \{\s*DiracBackend\.closeRenewals[\s\S]*ready\.createNewFile\(\)/);
  assert.match(RESTART, /!ready\.exists\(\) && alive\(old\)[\s\S]*Process\.killProcess\(old\)/);
  // Held through a long wait, or Android freezes it; let go of before it is
  // ended, or Android would start the app again for it.
  assert.match(RESTART, /if \(held == null && [^\n]*> long\) held = hold\(\)[\s\S]*held\?\.close\(\)[\s\S]*Process\.killProcess\(old\)/);
  assert.match(RESTART, /acquireUnstableContentProviderClient\(packageName \+ "\.fileprovider"\)/);
  // /proc hides the old process from Restart in a build that is not debuggable.
  assert.match(RESTART, /private fun alive\(pid: Int\) = try \{\s*Os\.kill\(pid, 0\)\s*true/);
  assert.doesNotMatch(RESTART, /File\("\/proc/);
  // Nothing of it waits on the old process's main thread, which must keep
  // answering a push: the thread ends the process if Restart does not.
  const over = RESTART.slice(RESTART.indexOf('fun over('), RESTART.indexOf('private fun granting('));
  const closing = over.match(/Thread \{[\s\S]*?\n {8}\}\.start\(\)/)?.[0];
  assert.ok(closing, 'the closing thread');
  assert.match(closing, /ready\.createNewFile\(\)[\s\S]*SystemClock\.sleep\(4000\)\s*Process\.killProcess\(Process\.myPid\(\)\)/);
  assert.doesNotMatch(over.replace(closing, ''), /\.join\(|sleep\(|killProcess|closeRenewals/);
  // The activity it was called for does nothing in the old process: its
  // intent goes to the new one, and it finishes before Tauri sees it.
  assert.match(over, /val next = Intent\(activity\.intent\)[\s\S]*activity\.intent = Intent\(\)/);
  const created = readFileSync(f.activity, 'utf8');
  assert.match(
    created,
    /override fun onCreate\(savedInstanceState: Bundle\?\) \{[^}]*?if \(Restart\.leaving\) \{\s*if \(Restart\.STAYS_UNTIL_COVERED\) \{\s*passing = true\s*(?:\/\/[^\n]*\s*)?Appearance\.start\(this\)\s*\}\s*super\.onCreate\(null\)\s*if \(!passing\) finish\(\)\s*return\s*\}\s*Appearance\.start\(this\)/
  );
  // On Android 10 and 11 only once Restart covers it, or the screen can be
  // black until Android has a picture for Restart.
  // Opened again meanwhile, it gives that intent to Restart too.
  assert.match(
    created,
    /if \(Restart\.leaving\) \{\s*super\.onNewIntent\(Intent\(\)\)\s*this\.intent = intent\s*Restart\.over\(this\)\s*return\s*\}/
  );
  assert.match(created, /override fun onStop\(\) \{\s*super\.onStop\(\)\s*if \(passing\) finish\(\)\s*\}/);
  assert.match(RESTART, /val STAYS_UNTIL_COVERED = Build\.VERSION\.SDK_INT < Build\.VERSION_CODES\.S\n/);
  assert.match(DIRAC_APPLICATION, /override fun onActivityResumed\(activity: Activity\) \{\s*if \(!ours\(activity\) \|\| Restart\.leaving\) return/);
  // A start Android dropped is made again, a few times, and only while
  // Restart is itself in front: a start under way has paused it. While the
  // screen is off it waits, however late Android pauses it.
  assert.match(RESTART, /override fun onPause\(\) \{\s*front = false\s*looper\.removeCallbacks\(again\)/);
  assert.match(RESTART, /private fun startAgain\(\) \{\s*if \(!front \|\| isFinishing\) return\s*(?:\/\/[^\n]*\s*)*if \(!screenOn\(\)\) \{\s*looper\.postDelayed\(again, AGAIN_MS\)\s*return\s*\}\s*waits \+= 1\s*[^\n]*\n\s*if \(arrived\(\) \|\| waits >= STARTS\) finish\(\) else startNext\(\)/);
  // Nothing of it stays under the app, to come back up later.
  assert.match(RESTART, /override fun onStop\(\) \{\s*super\.onStop\(\)\s*if \(starts > 0 && [^\n]*arrived\(\)\)\) finish\(\)/);
  // The restart someone asks for goes the same way, and so stores a renewal
  // under way as well; the backend calls it by name.
  assert.match(over, /@JvmStatic\s*fun app\(context: Context\) \{[^}]*leave\(context, Intent\.makeRestartActivityTask\(/);
  assert.match(over, /activity\.intent = Intent\(\)\s*leave\(activity, next\)/);
  assert.match(DIRAC_BACKEND_RULES, /^-keep class chat\.dirac\.backend\.Restart \{ public static void app\(android\.content\.Context\); \}$/m);
  // The old activity goes before its process does, and what Restart starts
  // clears nothing then: Android may have started the app for a tap already,
  // which came to the new process itself and wins. It goes only while Restart
  // is in front: a tap is on its way to it otherwise.
  assert.match(RESTART, /ended = endActivity\(old\)[\s\S]*?Process\.killProcess\(old\)/);
  assert.match(RESTART, /val end = now \|\| front\s*try \{\s*if \(end\) task\(\)\?\.finishAndRemoveTask\(\)\s*\} catch \(_: IllegalArgumentException\)/);
  // What Android started in the old process at its very end is started again.
  assert.match(RESTART, /if \(late == null\) oldIsGone\(ended\) else startDropped\(opening\)/);
  assert.match(RESTART, /val start = Intent\(next\)\.addCategory\(HANDED\)[\s\S]*?if \(cleared\) start\.flags = start\.flags and Intent\.FLAG_ACTIVITY_CLEAR_TASK\.inv\(\)\s*else start\.addFlags\(Intent\.FLAG_ACTIVITY_CLEAR_TASK\)/);
  // One window does not slide past the other where Android would do that.
  assert.match(RESTART, /if \(Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.TIRAMISU\) \{\s*start\.addFlags\(Intent\.FLAG_ACTIVITY_NO_ANIMATION\)\s*\}[\s\S]*?startActivity\(start\)/);
  assert.match(RESTART, /if \(!created && intent\.hasCategory\(HANDED\) && \(!opens \|\| opened\)\) return false/);
  assert.match(created, /if \(!Restart\.accepts\(intent, false\)\) return[\s\S]*DiracNotifications\.offerTap\(intent\)/);
  // An opening the old process was still given is handed on before it ends.
  assert.match(RESTART, /while \(ended && arrived\(\) && alive\(old\)[^\n]*\n\s*Process\.killProcess\(old\)/);
  assert.match(created, /Intent\.ACTION_SEND_MULTIPLE\) this\.intent = intent\s*DiracNotifications/);
  // Covered while it waits, it starts the app once it is in front again.
  assert.match(RESTART, /if \(front \|\| there && opens\(next\(intent\)\)\) startNext\(\) else if \(there\) finish\(\)/);
  assert.match(RESTART, /else if \(gone && starts == 0\) startNext\(\)/);
  assert.match(created, /if \(Restart\.leaving && !passing && !isFinishing\) Restart\.again\(this\)/);
  // A push's completion is called once, whatever goes wrong.
  assert.match(DIRAC_BACKEND, /val once = done\?\.let \{ OncePushDone\(it\) \}/);
  // R8 keeps what Rust calls by name.
  assert.match(DIRAC_BACKEND_RULES, /^-keep interface chat\.dirac\.backend\.PushDone \{ \*; \}$/m);
  assert.match(DIRAC_BACKEND_RULES, /^-keepclassmembers class \* implements chat\.dirac\.backend\.PushDone \{ void done\(boolean\); \}$/m);
});

test('DiracBackend: an application class named elsewhere stops the preparation', (t) => {
  const f = fixture(t);
  const manifest = readFileSync(f.manifest, 'utf8').replace('<application ', '<application android:name=".Other" ');
  writeFileSync(f.manifest, manifest);
  assert.throws(() => prepareAndroid(f.root), /already \.Other/);
});
