import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAndroidDebugPush } from './prepare-android-debug-push.mjs';
import { prepareAndroidPushWork } from './prepare-android-push-work.mjs';

const config = fileURLToPath(new URL('../src-tauri/google-services.json', import.meta.url));
const sources = fileURLToPath(new URL('./android-push/', import.meta.url));
const marker = ' // Dirac Firebase';
const googlePlugin = '    id("com.google.gms.google-services")';
const classpath = '        classpath("com.google.gms:google-services:4.6.0")';
const dependency = '    implementation("com.google.firebase:firebase-messaging:26.0.0")';

const manifestEntries = [
  '<!-- Dirac Firebase -->',
  '<service android:name="chat.dirac.DiracFirebaseMessagingService" android:exported="false">',
  '    <intent-filter>',
  '        <action android:name="com.google.firebase.MESSAGING_EVENT" />',
  '    </intent-filter>',
  '</service>',
  '<provider android:name="chat.dirac.DiracFirebaseStartup"',
  '    android:authorities="${applicationId}.dirac-firebase-startup"',
  '    android:exported="false" />',
  '<!-- End Dirac Firebase -->',
];

function patchGradle(path, enabled, insertions) {
  const before = readFileSync(path, 'utf8');
  let after = before.replace(/^.* \/\/ Dirac Firebase\r?\n/gm, '');
  if (enabled) {
    for (const [anchor, line] of insertions) {
      if (!anchor.test(after)) throw new Error(`Cannot configure Firebase in ${path}`);
      after = after.replace(anchor, (_, declaration, eol) => `${declaration}${eol}${line}${marker}${eol}`);
    }
  }
  if (before !== after) writeFileSync(path, after);
}

function patchManifest(path, enabled) {
  const before = readFileSync(path, 'utf8');
  let after = before.replace(/^[ \t]*<!-- Dirac Firebase -->[\s\S]*?<!-- End Dirac Firebase -->\r?\n/gm, '');
  if (enabled) {
    if (!after.includes('</application>')) throw new Error(`Cannot configure Firebase in ${path}`);
    const eol = after.includes('\r\n') ? '\r\n' : '\n';
    after = after.replace(/^([ \t]*)<\/application>/m, (_, indent) =>
      `${manifestEntries.map((line) => `${indent}    ${line}${eol}`).join('')}${indent}</application>`);
  }
  if (before !== after) writeFileSync(path, after);
}

export function firebaseRequired(value = process.env.DIRAC_REQUIRE_FIREBASE) {
  return value === '1' || value?.toLowerCase() === 'true';
}

export function prepareAndroidFirebase(genDir, configPath = config) {
  const app = join(genDir, 'app');
  const appConfig = join(app, 'google-services.json');
  const copiedConfig = join(app, '.dirac-google-services');
  const java = join(app, 'src/main/java/chat/dirac');

  if (existsSync(configPath)) {
    copyFileSync(configPath, appConfig);
    writeFileSync(copiedConfig, '');
  } else if (existsSync(copiedConfig)) {
    rmSync(appConfig, { force: true });
    rmSync(copiedConfig);
  }

  // Also accept a local file already in the generated app directory.
  const enabled = existsSync(appConfig);
  if (!enabled && firebaseRequired()) {
    throw new Error('DIRAC_REQUIRE_FIREBASE is set, but google-services.json is missing');
  }
  patchGradle(join(genDir, 'build.gradle.kts'), enabled, [
    [/^([ \t]*classpath\("com\.android\.tools\.build:gradle:[^"]+"\)[ \t]*)(\r?\n)/m, classpath],
  ]);
  patchGradle(join(app, 'build.gradle.kts'), enabled, [
    [/^([ \t]*id\("com\.android\.application"\)[ \t]*)(\r?\n)/m, googlePlugin],
    [/^(dependencies \{)(\r?\n)/m, dependency],
  ]);
  patchManifest(join(app, 'src/main/AndroidManifest.xml'), enabled);

  if (enabled) mkdirSync(java, { recursive: true });
  for (const file of ['DiracFirebaseMessagingService.kt', 'DiracFirebaseStartup.kt', 'DiracPushPayload.kt']) {
    const target = join(java, file);
    if (enabled) copyFileSync(join(sources, file), target);
    else rmSync(target, { force: true });
  }
  prepareAndroidDebugPush(genDir, enabled);
  prepareAndroidPushWork(genDir, enabled);
}
