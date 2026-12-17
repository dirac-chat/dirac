import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

// In-process flaky command runner: fails with `output` until it has run `failures` times.
function flaky(failures, output, code = 1) {
  let count = 0;
  return {
    runs: () => count,
    exec: async () => {
      count += 1;
      if (count <= failures) return { code, signal: null, tail: output };
      return { code: 0, signal: null, tail: '' };
    },
  };
}

test('retries a transient failure after growing pauses, and nothing else', async () => {
  const warnings = [];
  let pauses = [];
  const io = (exec) => ({
    sleep: async (seconds) => { pauses.push(seconds); },
    log: (line) => warnings.push(line),
    exec,
  });

  const a = flaky(2, gradle429);
  assert.equal(await run({ attempts: 3, pause: 60, command: 'gradle', args: [] }, io(a.exec)), 0);
  assert.equal(a.runs(), 3);
  assert.deepEqual(pauses, [60, 120]);

  pauses = [];
  const b = flaky(5, gradle429, 7);
  assert.equal(await run({ attempts: 3, pause: 60, command: 'gradle', args: [] }, io(b.exec)), 7);
  assert.equal(b.runs(), 3);
  assert.deepEqual(pauses, [60, 120]);

  pauses = [];
  const c = flaky(5, 'error[E0308]: mismatched types', 101);
  assert.equal(await run({ attempts: 3, pause: 60, command: 'cargo', args: [] }, io(c.exec)), 101);
  assert.equal(c.runs(), 1);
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

test('waits out a repository limit of many minutes with the default schedule', async () => {
  const pauses = [];
  const limit = flaky(5, longLimit);
  const io = { sleep: async (seconds) => { pauses.push(seconds); }, log: () => {}, exec: limit.exec };
  const { attempts, pause } = parseArgs(['--', 'npx', 'tauri', 'android', 'build']);
  // Limited through five runs, as through the three of the failed release and beyond.
  assert.equal(await run({ attempts, pause, command: 'npx', args: [] }, io), 0);
  assert.equal(limit.runs(), 6);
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
