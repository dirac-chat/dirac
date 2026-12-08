import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { mergeAssets, verifyAssets } from './web-asset-history.mjs';

const HOUR = 60 * 60 * 1000;
const START = 100 * 24 * HOUR;
const worker = (id) => `assets/worker-${String(id).padStart(8, '0')}.js`;
const shared = 'assets/shared-abcdefgh.wasm';
const call = (id) => `public/element-call/assets/call-${String(id).padStart(8, '0')}.js`;
const metadata = 'web-build.json';

async function fixture(t, target) {
  const root = await mkdtemp(join(tmpdir(), 'dirac-web-assets-'));
  let live;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1);
    const get = (name) => readFile(join(live, name));
    try {
      const file = live && (await get(path));
      if (!file) return res.writeHead(404).end();
      if (path.endsWith('.tflite')) return res.writeHead(200).end(file);
      const type = path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
      return res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(file);
    } catch {
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end(await get('index.html'));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function deploy(id, hours, { maxFiles, maxBytes, extra = {} } = {}) {
    const dir = await mkdtemp(join(root, 'build-'));
    const files = {
      [metadata]: JSON.stringify({ commit: 'a'.repeat(40), version: '2.0.0', protocol: 45, builtAt: id }),
      'index.html': `index ${id}`,
      'sw.js': `service worker ${id}`,
      [worker(id)]: `worker ${id}`,
      [`${worker(id)}.map`]: `map ${id}`,
      [call(id)]: `call ${id}`,
      [shared]: 'same wasm for all builds',
      ...extra,
    };
    for (const [file, contents] of Object.entries(files)) {
      const path = join(dir, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }
    const plan = await mergeAssets({ dir, origin, target, now: START + hours * HOUR, maxFiles, maxBytes });
    live = dir;
    return {
      plan,
      dir,
      retained: JSON.parse(await readFile(join(dir, metadata), 'utf8')).retained,
      read: (path) => readFile(join(dir, path), 'utf8'),
    };
  }
  return { deploy, origin };
}

test('retains the old workers, WASM and call chunks and replaces the entrypoints', async (t) => {
  const { deploy, origin } = await fixture(t, 'staging');
  const model = 'public/element-call/assets/model-abcdefgh.tflite';
  await deploy(1, 0, { extra: { [model]: 'model bytes' } });
  const two = await deploy(2, 1);
  assert.deepEqual(two.retained, [1]);
  assert.equal(await two.read(worker(1)), 'worker 1');
  assert.equal(await two.read(call(1)), 'call 1');
  assert.equal(await two.read(shared), 'same wasm for all builds');
  assert.equal(await two.read('index.html'), 'index 2');
  assert.equal(await two.read('sw.js'), 'service worker 2');
  await assert.rejects(two.read(`${worker(1)}.map`), { code: 'ENOENT' });
  assert.deepEqual(new Set(two.plan.paths), new Set([worker(1), call(1), shared, model]));
  await verifyAssets(origin, two.plan, 0);
  await rm(join(two.dir, worker(1)));
  await assert.rejects(verifyAssets(origin, two.plan, 0), /previous build's .* is unavailable/);
});

test('staging ages builds from replacement and prunes complete builds under the file cap', async (t) => {
  const { deploy } = await fixture(t, 'staging');
  await deploy(1, 0);
  await deploy(2, 40);
  assert.deepEqual((await deploy(3, 64)).retained, [2, 1]);
  const four = await deploy(4, 65);
  assert.deepEqual(four.retained, [3, 2]);
  assert.deepEqual((await deploy(5, 66, { maxFiles: 10 })).retained, [4]);
});

test('production keeps three previous releases even if they are older than thirty days', async (t) => {
  const { deploy } = await fixture(t, 'production');
  for (let id = 1; id <= 4; id += 1) {
    await deploy(id, id * 31 * 24);
  }
  const five = await deploy(5, 5 * 31 * 24);
  assert.deepEqual(five.retained, [4, 3, 2]);
  const six = await deploy(6, 5 * 31 * 24 + 1);
  const seven = await deploy(7, 5 * 31 * 24 + 2);
  assert.deepEqual(six.retained, [5, 4, 3]);
  assert.deepEqual(seven.retained, [6, 5, 4]);
  assert.deepEqual((await deploy(8, 5 * 31 * 24 + 3)).retained, [7, 6, 5, 4]);
});

test('counts unique bytes and refuses to overwrite an immutable URL with different content', async (t) => {
  const { deploy } = await fixture(t, 'staging');
  await deploy(1, 0, { extra: { [worker(1)]: 'a'.repeat(8000) } });
  await deploy(2, 1);
  const three = await deploy(3, 2, { maxBytes: 4000 });
  assert.deepEqual(three.retained, [2]);
  await assert.rejects(
    deploy(4, 3, { extra: { [shared]: 'changed shared bytes' } }),
    /Hashed asset collision/
  );
});
