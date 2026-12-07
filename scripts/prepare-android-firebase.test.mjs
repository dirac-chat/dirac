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
    for (const [name, original] of Object.entries(files)) assert.equal(read(name), original);
    assert.equal(has(service), false);
    assert.equal(has(payload), false);

    const androidApps = ['chat.dirac', 'chat.dirac.dev'].map((package_name) => ({
      client_info: { android_client_info: { package_name } },
    }));
    const json = JSON.stringify({ client: androidApps });
    writeFileSync(suppliedConfig, json);
    prepareAndroidFirebase(project, suppliedConfig);
    const enabled = [rootGradle, appGradle, manifest, config, service, payload].map(read);
    assert.match(read(rootGradle), /classpath\("com.google.gms:google-services:4\.6\.0"\)/);
    assert.match(read(appGradle), /id\("com.google.gms.google-services"\)/);
    assert.match(read(appGradle), /implementation\("com.google.firebase:firebase-messaging:26\.0\.0"\)/);
    assert.ok(read(appGradle).includes(`applicationId = "${id}"`));
    assert.match(read(manifest), /android:name="chat.dirac.DiracFirebaseMessagingService" android:exported="false"/);
    assert.equal(read(config), json);
    assert.match(read(service), /DiracBackend\.setPushToken\(applicationContext, "fcm", token\)/);

    prepareAndroidFirebase(project, suppliedConfig);
    assert.deepEqual([rootGradle, appGradle, manifest, config, service, payload].map(read), enabled);
    rmSync(suppliedConfig);
    prepareAndroidFirebase(project, suppliedConfig);
    for (const [name, original] of Object.entries(files)) assert.equal(read(name), original);
    for (const name of [service, payload, config]) assert.equal(has(name), false);
  });
}

test('an Android config supplied directly to the generated app is preserved', (t) => {
  const { project, read, has, file } = fixture(t, 'chat.dirac.dev');
  writeFileSync(file(config), '{}');
  prepareAndroidFirebase(project, file('missing.json'));
  assert.equal(read(config), '{}');
  assert.equal(has(service), true);
});
