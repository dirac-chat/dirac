import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectKeys, hasKey } from './desktop-smoke/lease.mjs';
import { createMacDiscovery, macDiscovery } from './desktop-smoke/mac-discovery.mjs';
import { findControl, resetFixtureSession } from './desktop-smoke/controls.mjs';

test('Mac smoke delegates native discovery to the HTTPS fixture', async (t) => {
  const fixture = 'https://test-smoke.trycloudflare.com';
  let requests = 0;
  const server = createMacDiscovery(fixture, () => { requests += 1; });
  t.after(() => server.close());
  server.listen(0, macDiscovery.host);
  await once(server, 'listening');
  const origin = `http://${macDiscovery.host}:${server.address().port}`;
  const response = await fetch(`${origin}/.well-known/matrix/client`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    'm.homeserver': { base_url: fixture },
    'org.matrix.msc4143.rtc_foci': [{ type: 'livekit', livekit_service_url: `${fixture}/sfu` }],
  });
  assert.equal((await fetch(`${origin}/_matrix/client/versions`)).status, 404);
  assert.equal((await fetch(`${origin}/.well-known/matrix/client`, { method: 'POST' })).status, 404);
  assert.equal(requests, 1);
});

/** A zip archive with one stored file, as a run's artifact comes. */
function archive(name, text) {
  const data = Buffer.from(text);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, Buffer.from(name), data, entry, Buffer.from(name), end]);
}

test('each desktop job has a key of its own, of which only the SHA-256 is handed on', { skip: process.platform === 'win32' }, async (t) => {
  const workflow = readFileSync(new URL('../.github/workflows/desktop-smoke.yml', import.meta.url), 'utf8');
  const steps = workflow.split(/^      - /m);
  const step = (name) => steps.find((each) => each.startsWith(`name: ${name}\n`));
  const temp = mkdtempSync(join(tmpdir(), 'dirac-lease-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const run = (name, extra) => {
    const [, how, body] = step(name).match(/^        run: (\||>-)\n((?: {10}.*\n)+)/m);
    const script = body.replace(/^ {10}/gm, '');
    execFileSync('bash', ['-eo', 'pipefail', '-c', how === '|' ? script : script.replaceAll('\n', ' ')], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, RUNNER_TEMP: temp, ...extra },
    });
  };
  run("Make this job's key for the fixture", { SMOKE_PLATFORM: 'macos' });
  const key = readFileSync(join(temp, 'desktop-smoke-key'), 'utf8');
  assert.match(key, /^[0-9a-f]{48}$/);
  const sum = readFileSync(join(temp, 'desktop-smoke-key-sum/macos.sha256'), 'utf8');
  assert.equal(sum, createHash('sha256').update(key).digest('hex'));

  // Uploaded: the sum, and the fixture's lease, which has no key in it.
  const uploads = steps.filter((each) => each.startsWith('uses: actions/upload-artifact@') || each.includes('\n        uses: actions/upload-artifact@'))
    .map((each) => each.match(/^          path: (.+)$/m)[1]);
  assert.ok(uploads.includes('${{ runner.temp }}/desktop-smoke-key-sum'));
  assert.ok(uploads.every((path) => !/desktop-smoke-key$/.test(path)));
  assert.match(step('Start disposable Synapse, peer and quick tunnel'), /^          export SMOKE_KEYS="\$fixture\/keys"$/m);
  assert.match(readFileSync(new URL('./desktop-smoke/fixture.mjs', import.meta.url), 'utf8'), /^const lease = keys \? undefined : random\(\);$/m);

  // The fixture's job finds the sum in its run once the job has uploaded it.
  const folder = join(temp, 'keys');
  const asked = [];
  await collectKeys(folder, ['macos'], {
    repository: 'example/dirac', run: '5', attempt: '2', wait: 1,
    api: (path) => {
      asked.push(path);
      if (path.endsWith('/zip')) return archive('macos.sha256', sum);
      return Buffer.from(JSON.stringify({ artifacts: asked.length < 2 ? [] : [{ id: 7 }] }));
    },
  });
  const listed = 'repos/example/dirac/actions/runs/5/artifacts?name=desktop-smoke-key-macos-2';
  assert.deepEqual(asked, [listed, listed, 'repos/example/dirac/actions/artifacts/7/zip']);
  assert.equal(hasKey(folder, 'macos', `Bearer ${key}`), true);
  for (const [lane, authorization] of [['macos', `Bearer ${sum}`], ['macos', undefined], ['macos', key], ['windows', `Bearer ${key}`]]) {
    assert.equal(hasKey(folder, lane, authorization), false);
  }

  // The suite reads the address and the job's own key from the lease, as before.
  const lease = join(temp, 'lease.json');
  run("Add this job's key to the lease", { SMOKE_LEASE: lease });
  assert.equal(existsSync(lease), false);
  writeFileSync(lease, JSON.stringify({ url: 'https://test-smoke.trycloudflare.com' }));
  run("Add this job's key to the lease", { SMOKE_LEASE: lease });
  assert.deepEqual(JSON.parse(readFileSync(lease, 'utf8')), { url: 'https://test-smoke.trycloudflare.com', lease: key });
});

test('Desktop smoke tries each Mac2 locator separately', async () => {
  const attempts = [];
  const session = {
    find: async (selector, strategy) => {
      attempts.push([selector, strategy]);
      return selector === '//Second' || selector === '#composer' ? ['editor'] : [];
    },
  };
  const locator = ['#composer', '//First', '//Second', '//Third'];
  assert.deepEqual(await findControl(session, true, locator), ['editor']);
  assert.deepEqual(await findControl(session, false, locator), ['editor']);
  assert.deepEqual(attempts, [
    ['//First', 'xpath'],
    ['//Second', 'xpath'],
    ['#composer', undefined],
  ]);
});

test('Desktop smoke signs out the preceding fixture session before a new sign-in', async () => {
  const roomName = 'Smoke Room';
  const screens = ['Homeserver', roomName];
  const resets = [];
  for (const shown of screens) {
    await resetFixtureSession(roomName, async (text) => text === shown, async () => {
      resets.push(shown);
    });
  }
  assert.deepEqual(resets, [roomName]);
});
