import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createConsolePolicy, createDevLogFilter, isFrameworkChatter } from './android-dev-console.mjs';

const noise = '01-01 12:59:18.324 24034 24034 I View : setRequestedFrameRate frameRate=-4.0, this=chat.dirac.dev.RustWebView';

test('hides routine framework tags from both screenshots, including colored output', () => {
  for (const tag of ['View', 'VRI[MainActivity]@ad7cf25', 'IDS_TAG', 'BufferQueueProducer',
    'BLASTBufferQueue_Java', 'SurfaceComposerClient', 'HWUI', 'AdrenoVK-0',
    'WebViewFactory', 'cr_LibraryLoader', 'chat.dirac.dev', 'UnknownFutureVendorTag']) {
    for (const level of ['V', 'D', 'I']) {
      const line = noise.replace('I View', `${level} ${tag}`).replace('setRequestedFrameRate', 'routineMessage');
      assert.ok(isFrameworkChatter(line), line);
      assert.ok(isFrameworkChatter(`\x1b[33m${line}\x1b[0m`), line);
    }
  }
});

test('keeps app console/native logs, every warning/error, and build output', () => {
  for (const line of [noise.replace(' I View', ' W View'), noise.replace(' I View', ' E View'),
    noise.replace(' I View', ' F DEBUG'), noise.replace(' I View', ' E BufferQueueProducer'),
    noise.replace('I View', 'I RustStdoutStderr'), noise.replace('I View', 'I Tauri/Console'),
    noise.replace('I View', 'I Tauri/Connectivity'), noise.replace('I View', 'I ShareTarget'),
    noise.replace('I View', 'D Tauri/Console'), noise.replace('I View', 'I dirac'),
    noise.replace('I View', 'I chromium').replace('setRequestedFrameRate', '[INFO:CONSOLE(42)]'),
    `Build warning: ${noise}`, 'Warning: SDK processing. schema mismatch']) {
    assert.ok(!isFrameworkChatter(line), line);
  }
});

test('handles fragmented UTF-8 and log lines without changing retained output', async () => {
  const filter = createDevLogFilter();
  let output = '';
  filter.on('data', (data) => { output += data.toString(); });
  const complete = new Promise((resolve) => filter.on('end', resolve));
  const before = '\x1b[32mFrontend ready ✓\x1b[0m\r\n';
  const after = '01-01 12:59:18.324 24034 24034 E View : failure\nLast line';
  for (const byte of Buffer.from(`${before}\x1b[33m${noise}\x1b[0m\r\n${after}`)) filter.write(Buffer.from([byte]));
  filter.end();
  await complete;
  assert.equal(output, before + after);
});

test('wrapper filters both output streams and preserves errors and exit status', () => {
  const result = spawnSync(process.execPath, ['scripts/android-dev-console.mjs', '-e',
    `console.log(${JSON.stringify(noise)}); console.error(${JSON.stringify(noise.replace('View', 'IDS_TAG'))}); console.log('app log'); console.error('build error'); process.exitCode = 7;`], { encoding: 'utf8' });
  assert.equal(result.status, 7);
  assert.equal(result.stdout.trim(), 'app log');
  assert.match(result.stderr, /\nbuild error\r?\n/);
  const logPath = result.stderr.match(/^Full Android dev log: (.+)\r?$/m)[1].trim();
  const fullLog = readFileSync(logPath, 'utf8');
  assert.ok(fullLog.includes(noise));
  assert.ok(fullLog.includes(noise.replace('View', 'IDS_TAG')));
  assert.ok(fullLog.includes('app log'));
  assert.ok(fullLog.includes('build error'));
});

const consoleLine = (message, level = 'W') => `01-01 12:45:19.991 6844 6844 ${level} Tauri/Console: ${message}\n`;

test('groups the screenshot flood even when every Matrix event/key is different', () => {
  const policy = createConsolePolicy({ now: () => 0 });
  let output = '';
  for (let i = 0; i < 200; i++) {
    for (const message of [
      `File: http://localhost:9080/node_modules/chunk.js?v=${i} - Line 26 - Msg: WARN matrix_sdk_crypto::machine: Failed to decrypt a room event: Can't find the room key`,
      '    at /home/runner/crates/matrix-sdk-crypto/src/machine/mod.rs:2313',
      `    in matrix_sdk_crypto::machine::decrypt_room_event with room_id="room${i}" sender_key="key${i}"`,
      `File: http://localhost:9080/chunk.js - Line 26 - Msg: Error decrypting event (id=event${i}): DecryptionError[msg: This message was sent when we were not a member of the room.]`,
      `File: http://localhost:9080/chunk.js - Line 26 - Msg: Decrypted event event${i} is not in room room${i}: ignoring`,
    ]) output += policy.render(consoleLine(message));
  }
  assert.equal(output.trim().split('\n').length, 1);
  assert.match(output, /Matrix decryption\/history diagnostics grouped/);
  assert.ok(!output.includes('sender_key'));
  assert.match(policy.finish(), /1000 Matrix diagnostic lines/);
  assert.match(policy.render(consoleLine('Unrelated database failure', 'E')), /Unrelated database failure/);
});

test('bounds new warning/error floods, preserves fatal and build failures, and resets the budget', () => {
  let time = 0;
  const policy = createConsolePolicy({ now: () => time });
  let output = '';
  for (let i = 0; i < 1000; i++) output += policy.render(consoleLine(`Different warning ${i}: ${'x'.repeat(1000)}`));
  for (let i = 0; i < 100; i++) output += policy.render(consoleLine(`Error ${i}`, 'E'));
  assert.equal(output.trim().split('\n').length, 10);
  assert.ok(output.split('\n').every(line => line.length < 320));
  assert.match(policy.render(consoleLine('Fatal signal', 'F')), /Fatal signal/);
  assert.equal(policy.render('BUILD FAILED\n'), 'BUILD FAILED\n');
  time = 5000;
  assert.match(policy.render(consoleLine('New warning')), /1090 additional log lines saved[\s\S]*New warning/);
});

test('compact console captures every original byte across both streams', async () => {
  const policy = createConsolePolicy({ now: () => 0 });
  const captured = [];
  let output = '';
  const input = consoleLine('Error decrypting event event-1') + consoleLine('Error decrypting event event-2') + noise + '\n';
  const filter = createDevLogFilter({ policy, capture: chunk => captured.push(Buffer.from(chunk)) });
  filter.on('data', chunk => { output += chunk.toString(); });
  const ended = new Promise(resolve => filter.on('end', resolve));
  for (const byte of Buffer.from(input)) filter.write(Buffer.from([byte]));
  filter.end();
  await ended;
  assert.equal(Buffer.concat(captured).toString(), input);
  assert.equal(output.trim().split('\n').length, 1);
});

test('Windows cancellation stops the child tree and returns 130', { skip: process.platform !== 'win32' }, () => {
  const result = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,setTimeout(()=>process.emit("SIGINT"),1500)',
    'scripts/android-dev-console.mjs', '-e',
    `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); console.log(child.pid); setInterval(()=>{},1000);`,
  ], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 130, result.stderr);
  const descendant = Number(result.stdout.trim());
  assert.ok(descendant > 0);
  assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' });
});
