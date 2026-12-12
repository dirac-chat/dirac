import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sources = fileURLToPath(new URL('./android-push/', import.meta.url));
const javaFiles = [
  'DiracPendingPushes.kt',
  'DiracPushDrain.kt',
  'DiracPushWork.kt',
  'DiracPushWakeService.kt',
  'DiracReadLooks.kt',
];
const gradleMarker = '// Dirac push work';
const manifestMarker = 'Dirac push work';

function block(lines, indent, eol) {
  return lines.map((line) => `${indent}${line}${eol}`).join('');
}

function patchManifest(path, enabled) {
  const before = readFileSync(path, 'utf8');
  let after = before.replace(/^[ \t]*<!-- Dirac push work -->[\s\S]*?<!-- End Dirac push work -->\r?\n/gm, '');
  if (enabled) {
    const eol = after.includes('\r\n') ? '\r\n' : '\n';
    const applicationClose = /^([ \t]*)<\/application>/m;
    const manifestClose = /^([ \t]*)<\/manifest>/m;
    if (!applicationClose.test(after) || !manifestClose.test(after)) {
      throw new Error(`Cannot configure push work in ${path}`);
    }
    const marked = (lines, indent) => block(
      [`<!-- ${manifestMarker} -->`, ...lines, `<!-- End ${manifestMarker} -->`], indent, eol,
    );
    after = after.replace(applicationClose, (_, indent) => marked([
      '<service android:name="chat.dirac.DiracPushWakeService"',
      '    android:foregroundServiceType="shortService" android:exported="false" />',
      '<provider android:name="chat.dirac.DiracPushRecovery"',
      '    android:authorities="${applicationId}.dirac-push-recovery" android:exported="false" />',
    ], `${indent}    `) + `${indent}</application>`);
    after = after.replace(manifestClose, (_, indent) => marked([
      '<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
      '<uses-permission android:name="android.permission.WAKE_LOCK" />',
    ], `${indent}    `) + `${indent}</manifest>`);
  }
  if (after !== before) writeFileSync(path, after);
}

export function prepareAndroidPushWork(genDir, firebaseEnabled) {
  const app = join(genDir, 'app');
  const gradle = join(app, 'build.gradle.kts');
  const before = readFileSync(gradle, 'utf8');
  const configuration = firebaseEnabled ? 'implementation' : 'debugImplementation';
  const workSourceSet = firebaseEnabled ? 'main' : 'debug';
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const after = before.replace(/\r?\n\/\/ Dirac push work\r?\n[\s\S]*?\/\/ End Dirac push work\r?\n/g, '')
    .trimEnd() + (`\n${gradleMarker}
dependencies {
    ${configuration}("androidx.work:work-runtime:2.12.0")
}
android {
    sourceSets.named("${workSourceSet}") {
        kotlin.directories += "src/push-work/java"
    }
}
// End Dirac push work
`).replaceAll('\n', eol);
  if (after !== before) writeFileSync(gradle, after);

  // WorkManager persists worker class names across app updates.
  const rules = join(app, 'proguard-dirac-push-work.pro');
  if (firebaseEnabled) {
    writeFileSync(rules, `-keep class chat.dirac.DiracPushWorker { public <init>(android.content.Context, androidx.work.WorkerParameters); }
-keep class chat.dirac.DiracReadLookWorker { public <init>(android.content.Context, androidx.work.WorkerParameters); }
-keep class chat.dirac.notifications.DiracNotifications {
    public static final int ID_SERVICE;
    public static android.app.Notification serviceNotification(android.content.Context);
}
`);
  } else {
    rmSync(rules, { force: true });
  }

  for (const sourceSet of ['main', 'debug']) {
    patchManifest(join(app, 'src', sourceSet, 'AndroidManifest.xml'), sourceSet === workSourceSet);
  }

  const java = join(app, 'src/push-work/java/chat/dirac');
  mkdirSync(java, { recursive: true });
  for (const file of javaFiles) copyFileSync(join(sources, file), join(java, file));

  const tests = join(app, 'src/testDebug/java/chat/dirac');
  mkdirSync(tests, { recursive: true });
  copyFileSync(join(sources, 'DiracPushWorkTest.kt'), join(tests, 'DiracPushWorkTest.kt'));
}
