import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { prepareAndroidDebugPush } from './prepare-android-debug-push.mjs';

test('adds the shell-protected receiver and payload to debug only', (t) => {
  const project = mkdtempSync(join(tmpdir(), 'dirac-debug-push-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const main = join(project, 'app/src/main/AndroidManifest.xml');
  const debug = join(project, 'app/src/debug/AndroidManifest.xml');
  const debugSource = join(project, 'app/src/debug/java/chat/dirac');
  const mainXml = '<manifest><application /></manifest>';
  mkdirSync(dirname(main), { recursive: true });
  mkdirSync(dirname(debug), { recursive: true });
  writeFileSync(main, mainXml);
  writeFileSync(debug, '<manifest><application android:label="Debug"></application></manifest>');

  prepareAndroidDebugPush(project, false);
  assert.equal(readFileSync(main, 'utf8'), mainXml);
  const patched = readFileSync(debug, 'utf8');
  assert.match(patched, /android:label="Debug"/);
  assert.match(patched, /android:name="chat.dirac.DiracDebugPushReceiver"/);
  assert.match(patched, /android:permission="android.permission.DUMP"/);
  assert.equal(existsSync(join(debugSource, 'DiracDebugPushReceiver.kt')), true);
  assert.equal(existsSync(join(debugSource, 'DiracPushPayload.kt')), true);
  assert.equal(existsSync(join(project, 'app/src/release')), false);

  prepareAndroidDebugPush(project, true);
  assert.equal(readFileSync(debug, 'utf8'), patched);
  assert.equal(existsSync(join(debugSource, 'DiracPushPayload.kt')), false);
});
