import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isTransientFailure, parseArgs, pauseAfter, run } from './retry-on-network.mjs';

const script = fileURLToPath(new URL('./retry-on-network.mjs', import.meta.url));

// What Gradle printed when Maven Central limited the runner (shortened).
const gradle429 = `* What went wrong:
A problem occurred configuring project ':buildSrc'.
> Could not resolve all artifacts for configuration 'classpath'.
            > Could not GET 'https://repo.maven.apache.org/maven2/org/example/plugin/1.0/plugin-1.0.pom'.
               > Received status code 429 from server: Too Many Requests
BUILD FAILED in 16s
`;

test('only failures of a repository or the network count as transient', () => {
  assert.ok(isTransientFailure(gradle429));
  for (const output of [
    'Received status code 503 from server: Service Unavailable',
    'Received status code 502 from server: Bad Gateway',
    'java.net.SocketTimeoutException: Read timed out',
    'Connect timed out',
    'java.net.SocketException: Connection reset',
    'javax.net.ssl.SSLHandshakeException: Remote host terminated the handshake',
    'java.net.UnknownHostException: repo.maven.apache.org',
    'error: failed to download: [6] Could not resolve host: index.crates.io',
    'npm error 503 Service Unavailable - GET https://registry.npmjs.org/x',
  ]) {
    assert.ok(isTransientFailure(output), output);
  }
  for (const output of [
    'error[E0308]: mismatched types',
    'Received status code 404 from server: Not Found',
    'Received status code 401 from server: Unauthorized',
    'e: file:///app/MainActivity.kt:3:1 Unresolved reference',
    "Could not find org.example:missing:1.0.",
    '::error::The APK versionCode is not 1000000001',
    'BUILD FAILED in 2m',
  ]) {
    assert.ok(!isTransientFailure(output), output);
  }
});

test('the command line takes the attempts, the pause and the command', () => {
  assert.deepEqual(parseArgs(['--', 'npx', 'tauri', 'build']), { attempts: 6, pause: 60, command: 'npx', args: ['tauri', 'build'] });
  assert.deepEqual(parseArgs(['--attempts', '4', '--pause', '30', '--', 'gradle', '--', 'x']), {
    attempts: 4, pause: 30, command: 'gradle', args: ['--', 'x'],
  });
  for (const bad of [[], ['npx'], ['--'], ['--attempts', '0', '--', 'x'], ['--pause', 'soon', '--', 'x'], ['--tries', '2', '--', 'x']]) {
    assert.throws(() => parseArgs(bad), JSON.stringify(bad));
  }
});

// A command that fails with `output` until it has run `failures` times, counting its runs in `counter`.
const flaky = (counter, failures, output, code = 1) => ({
  command: process.execPath,
  args: ['-e', `const fs=require('fs');const n=(fs.existsSync(${JSON.stringify(counter)})?+fs.readFileSync(${JSON.stringify(counter)},'utf8'):0)+1;`
    + `fs.writeFileSync(${JSON.stringify(counter)},String(n));if(n<=${failures}){process.stderr.write(${JSON.stringify(output)});process.exit(${code})}`],
});

test('retries a transient failure after growing pauses, and nothing else', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sink = { write: () => true };
  const warnings = [];
  const runs = (name) => Number(readFileSync(join(dir, name), 'utf8'));

  let pauses = [];
  const io = { sleep: async (seconds) => { pauses.push(seconds); }, out: sink, err: sink, log: (line) => warnings.push(line) };
  assert.equal(await run({ attempts: 3, pause: 60, ...flaky(join(dir, 'a'), 2, gradle429) }, io), 0);
  assert.equal(runs('a'), 3);
  assert.deepEqual(pauses, [60, 120]);

  pauses = [];
  assert.equal(await run({ attempts: 3, pause: 60, ...flaky(join(dir, 'b'), 5, gradle429, 7) }, io), 7);
  assert.equal(runs('b'), 3);
  assert.deepEqual(pauses, [60, 120]);

  pauses = [];
  assert.equal(await run({ attempts: 3, pause: 60, ...flaky(join(dir, 'c'), 5, 'error[E0308]: mismatched types', 101) }, io), 101);
  assert.equal(runs('c'), 1);
  assert.deepEqual(pauses, []);
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /^::warning::.* \(attempt 1 of 3\); running it again in 60 s$/);
});

// A limit that outlasts the first minutes: an invented artifact, the same answer.
const longLimit = `> Could not resolve com.example.widgets:gizmo-gradle-plugin:4.2.0.
   > Could not GET 'https://repo.maven.apache.org/maven2/com/example/widgets/gizmo-gradle-plugin/4.2.0/gizmo-gradle-plugin-4.2.0.pom'.
      > Received status code 429 from server: Too Many Requests
BUILD FAILED in 7s
`;

test('waits out a repository limit of many minutes with the default schedule', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sink = { write: () => true };
  const pauses = [];
  const io = { sleep: async (seconds) => { pauses.push(seconds); }, out: sink, err: sink, log: () => {} };
  const { attempts, pause } = parseArgs(['--', 'npx', 'tauri', 'android', 'build']);
  // Limited through five runs, as through the three of the failed release and beyond.
  assert.equal(await run({ attempts, pause, ...flaky(join(dir, 'limit'), 5, longLimit) }, io), 0);
  assert.equal(Number(readFileSync(join(dir, 'limit'), 'utf8')), 6);
  assert.deepEqual(pauses, [60, 120, 240, 480, 600]);
  // Well past the seven minutes the limit lasted, waits alone.
  assert.ok(pauses.reduce((a, b) => a + b) >= 20 * 60);
  // Doubling, never past ten minutes unless the first pause is longer.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => pauseAfter(n, 60)), [60, 120, 240, 480, 600, 600, 600]);
  assert.deepEqual([1, 2].map((n) => pauseAfter(n, 900)), [900, 900]);
});

test('passes the output through and exits with the command\'s code', () => {
  const result = spawnSync(process.execPath, [script, '--attempts', '1', '--', process.execPath, '-e', 'console.log("built");process.exit(3)'], { encoding: 'utf8' });
  assert.equal(result.status, 3);
  assert.equal(result.stdout, 'built\n');
  assert.equal(spawnSync(process.execPath, [script, 'npx']).status, 1);
});
