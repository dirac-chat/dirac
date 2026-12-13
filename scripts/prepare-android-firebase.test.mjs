import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { prepareAndroidFirebase } from './prepare-android-firebase.mjs';

const rootGradle = 'build.gradle.kts';
const appGradle = 'app/build.gradle.kts';
const manifest = 'app/src/main/AndroidManifest.xml';
const config = 'app/google-services.json';
const service = 'app/src/main/java/chat/dirac/DiracFirebaseMessagingService.kt';
const payload = 'app/src/main/java/chat/dirac/DiracPushPayload.kt';
const debug = 'app/src/debug/AndroidManifest.xml';
const wake = 'app/src/push-work/java/chat/dirac/DiracPushWakeService.kt';
const workerRules = 'app/proguard-dirac-push-work.pro';
const startup = 'app/src/main/java/chat/dirac/DiracFirebaseStartup.kt';

function fixture(t, id) {
  const project = mkdtempSync(join(tmpdir(), 'dirac-firebase-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const files = {
    [rootGradle]: 'buildscript {\n    dependencies {\n        classpath("com.android.tools.build:gradle:9.5.3")\n    }\n}\n',
    [appGradle]: `plugins {\n    id("com.android.application")\n}\nandroid {\n    applicationId = "${id}"\n}\ndependencies {\n}\n`,
    [manifest]: '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n    <application>\n    </application>\n</manifest>\n',
  };
  for (const [name, text] of Object.entries(files)) {
    const path = join(project, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return {
    project,
    files,
    read: (name) => readFileSync(join(project, name), 'utf8'),
    has: (name) => existsSync(join(project, name)),
    file: (name) => join(project, name),
  };
}

for (const id of ['chat.dirac', 'chat.dirac.dev']) {
  test(`Firebase is optional and idempotent for ${id}`, (t) => {
    const { project, files, read, has, file } = fixture(t, id);
    const suppliedConfig = file('fixture-google-services.json');
    prepareAndroidFirebase(project, suppliedConfig);
    assert.equal(read(rootGradle), files[rootGradle]);
    assert.equal(read(manifest), files[manifest]);
    assert.match(read(appGradle), /debugImplementation\("androidx\.work:work-runtime:/);
    assert.match(read(debug), /android:foregroundServiceType="shortService"/);
    assert.match(read(debug), /android\.permission\.WAKE_LOCK/);
    assert.match(read(appGradle), /sourceSets.named\("debug"\)/);
    assert.equal(has(wake), true);
    assert.equal(has(workerRules), false);
    const disabledGradle = read(appGradle);
    assert.equal(has(service), false);
    assert.equal(has(payload), false);
    assert.equal(has(startup), false);

    const androidApps = ['chat.dirac', 'chat.dirac.dev'].map((package_name) => ({
      client_info: { android_client_info: { package_name } },
    }));
    const json = JSON.stringify({ client: androidApps });
    writeFileSync(suppliedConfig, json);
    prepareAndroidFirebase(project, suppliedConfig);
    const enabled = [rootGradle, appGradle, manifest, config, service, payload, startup].map(read);
    assert.match(read(rootGradle), /classpath\("com.google.gms:google-services:4\.6\.0"\)/);
    assert.match(read(appGradle), /id\("com.google.gms.google-services"\)/);
    assert.match(read(appGradle), /implementation\("com.google.firebase:firebase-messaging:26\.0\.0"\)/);
    assert.ok(read(appGradle).includes(`applicationId = "${id}"`));
    assert.match(read(manifest), /android:name="chat.dirac.DiracFirebaseMessagingService" android:exported="false"/);
    assert.match(read(manifest), /android:name="chat.dirac.DiracFirebaseStartup"/);
    assert.match(read(manifest), /android:foregroundServiceType="shortService"/);
    assert.match(read(manifest), /android:exported="false"/);
    assert.doesNotMatch(read(debug), /android:foregroundServiceType/);
    assert.equal(has(wake), true);
    assert.match(read(workerRules), /-keep class chat\.dirac\.DiracPushWorker/);
    assert.match(read(manifest), /<receiver android:name="chat\.dirac\.DiracReadLookReceiver" android:exported="false" \/>/);
    assert.match(read(workerRules), /serviceNotification\(android\.content\.Context\)/);
    assert.match(read(appGradle), /sourceSets.named\("main"\)/);
    assert.doesNotMatch(read(appGradle), /debugImplementation\("androidx\.work:/);
    assert.ok(read(manifest).includes('android:authorities="${applicationId}.dirac-firebase-startup"'));
    assert.match(read(startup), /FirebaseMessaging\.getInstance\(\)\.token\.addOnSuccessListener/);
    assert.match(read(startup), /DiracBackend\.setPushToken\(app, "fcm", token\)/);
    assert.equal(read(config), json);
    assert.match(read(service), /DiracBackend\.setPushToken\(applicationContext, "fcm", token\)/);

    prepareAndroidFirebase(project, suppliedConfig);
    assert.deepEqual([rootGradle, appGradle, manifest, config, service, payload, startup].map(read), enabled);
    rmSync(suppliedConfig);
    prepareAndroidFirebase(project, suppliedConfig);
    assert.equal(read(rootGradle), files[rootGradle]);
    assert.equal(read(manifest), files[manifest]);
    assert.equal(read(appGradle), disabledGradle);
    assert.match(read(appGradle), /sourceSets.named\("debug"\)/);
    assert.equal(has(wake), true);
    assert.equal(has(workerRules), false);
    for (const name of [service, payload, startup, config]) assert.equal(has(name), false);
  });
}

test('an Android config supplied directly to the generated app is preserved', (t) => {
  const { project, read, has, file } = fixture(t, 'chat.dirac.dev');
  writeFileSync(file(config), '{}');
  prepareAndroidFirebase(project, file('missing.json'));
  assert.equal(read(config), '{}');
  assert.equal(has(service), true);
});

test('a required Firebase config fails Android preparation when absent', (t) => {
  const { project, file } = fixture(t, 'chat.dirac.dev');
  const previous = process.env.DIRAC_REQUIRE_FIREBASE;
  process.env.DIRAC_REQUIRE_FIREBASE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.DIRAC_REQUIRE_FIREBASE;
    else process.env.DIRAC_REQUIRE_FIREBASE = previous;
  });
  assert.throws(() => prepareAndroidFirebase(project, file('missing.json')), /google-services\.json is missing/);
});
