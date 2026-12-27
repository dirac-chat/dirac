import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ASSETS } from './release-assets.mjs';
import { hostedDigest, releaseMarker } from './release-publication.mjs';
import { effectiveHeaders, headersProblem, parseHeaders } from './check-web-dist.mjs';
import { mergeAssets, previousReleaseArtifact, verifyAssets, withKeptFiles } from './web-asset-history.mjs';

const HOUR = 60 * 60 * 1000;
const START = 100 * 24 * HOUR;
const worker = (id) => `static/worker-${String(id).padStart(8, '0')}.js`;
const shared = 'static/shared-abcdefgh.wasm';
const call = (id) => `public/element-call/assets/call-${String(id).padStart(8, '0')}.js`;
const metadata = 'web-build.json';

/** `missing`: with what header a file that is not there is refused, or 'page' for the index in its place. */
async function fixture(t, target, options = { missing: 'no-store' }) {
  const root = await mkdtemp(join(tmpdir(), 'dirac-web-assets-'));
  let live;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    const get = (name) => readFile(join(live, name));
    try {
      const file = live && (await get(path));
      if (!file) return res.writeHead(404).end();
      if (path.endsWith('.tflite')) return res.writeHead(200).end(file);
      const type = path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
      return res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(file);
    } catch {
      if (options.missing !== 'page') return res.writeHead(404, { 'Cache-Control': options.missing }).end();
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end(await get('index.html'));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function deploy(id, hours, { maxFiles, maxBytes, extra = {}, legacy = false, seed } = {}) {
    const dir = await mkdtemp(join(root, 'build-'));
    const files = {
      [metadata]: JSON.stringify({ commit: 'a'.repeat(40), version: '2.0.0', protocol: 45, builtAt: id }),
      _headers: '',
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
    if (legacy) {
      await rm(join(dir, metadata));
      live = dir;
      return { dir };
    }
    const plan = await mergeAssets({ dir, origin, target, now: START + hours * HOUR, maxFiles, maxBytes, seed });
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

test('finds the exact prior production artifact from the published release', () => {
  const project = 'repos/example/dirac';
  const commit = 'a'.repeat(40);
  const run = '123';
  const artifact = '456';
  const tag = 'v2.0.0-alpha.1';
  const assets = [...ASSETS.map(({ name }) => name), 'latest.json'].map((name) => ({
    name,
    size: 10,
    state: 'uploaded',
    digest: `sha256:${'b'.repeat(64)}`,
  }));
  const state = {
    draft: false,
    prerelease: false,
    assets,
    body: releaseMarker({ commit, run, artifact, assets: hostedDigest(assets) }),
  };
  const created_at = new Date(START).toISOString();
  const archive = { id: Number(artifact), expired: false, workflow_run: { id: Number(run) }, created_at };
  const responses = {
    [`${project}/actions/workflows/release.yml/runs?event=push&status=success&per_page=1`]: {
      workflow_runs: [{ id: Number(run), head_branch: tag, head_sha: commit }],
    },
    [`${project}/releases/tags/${tag}`]: state,
    [`${project}/actions/artifacts/${artifact}`]: archive,
  };
  const find = () => previousReleaseArtifact('example/dirac', (path) => responses[path]);
  assert.deepEqual(find(), { run, artifact, created: START });
  archive.expired = true;
  assert.equal(find(), undefined);
});

test('seeds the first production inventory from a saved release that matches live HTML', async (t) => {
  const { deploy, origin } = await fixture(t, 'production');
  const saved = await deploy(1, 0, { legacy: true });
  // The downloaded artifact and the live deployment came from the same
  // build, but the live site did not publish an inventory yet.
  const two = await deploy(2, 1, { seed: { dir: saved.dir, created: START } });
  assert.deepEqual(two.retained, [START]);
  assert.equal(await two.read(worker(1)), 'worker 1');
  assert.deepEqual(new Set(two.plan.paths), new Set([worker(1), call(1), shared]));
  await verifyAssets(origin, two.plan, 0);
});

test('does not seed from a saved release whose entrypoint differs from the live site', async (t) => {
  const { deploy } = await fixture(t, 'production');
  const saved = await deploy(1, 0, { legacy: true });
  await deploy(2, 1, { legacy: true });
  const three = await deploy(3, 2, { seed: { dir: saved.dir, created: START } });
  assert.deepEqual(three.retained, []);
});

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

test('refuses a deployment that answers a missing file with the page, or lets it be kept', async (t) => {
  for (const [missing, problem] of [
    ['page', /A missing file is answered with HTTP 200/],
    ['public, max-age=31536000, immutable', /HTTP 404, Cache-Control: public/],
  ]) {
    const { deploy, origin } = await fixture(t, 'staging', { missing });
    const { plan } = await deploy(1, 0);
    await assert.rejects(verifyAssets(origin, plan, 0), problem);
  }
});

const KEPT = 'public, max-age=31536000, immutable';

test('browsers keep the files a deployment has, and nothing it answers for one it does not', async (t) => {
  const { deploy } = await fixture(t, 'staging');
  const shipped = await readFile(new URL('../web/public/_headers', import.meta.url), 'utf8');
  await deploy(1, 0, { extra: { _headers: shipped } });
  const two = await deploy(2, 1, { extra: { _headers: shipped } });
  const headers = await two.read('_headers');
  const cached = (path) => effectiveHeaders(headers, path).get('cache-control');
  assert.equal(cached(`/${worker(2)}`), KEPT);
  assert.equal(cached(`/${shared}`), KEPT);
  // Asked again each time: a missing file, those of the build before and all that has no hash.
  for (const path of [`/${worker(3)}`, '/static/', '/static/a', `/${worker(1)}`, `/${call(2)}`, '/', '/404', '/sw.js']) {
    assert.equal(cached(path), undefined, path);
  }
  assert.equal(cached('/web-build.json'), 'no-store');
  assert.equal(headersProblem(headers), undefined);
  // The page comes with the 404, also at an address like /login.
  assert.equal(await two.read('404.html'), await two.read('index.html'));
  const config = JSON.parse(
    (await readFile(new URL('../web/wrangler.jsonc', import.meta.url), 'utf8')).replace(/^\s*\/\/.*$/gm, '')
  );
  for (const { main, assets } of [config, ...Object.values(config.env)]) {
    assert.deepEqual([main, assets], [undefined, { directory: './dist/', not_found_handling: '404-page' }]);
  }
  for (const workflow of ['web', 'release']) {
    const text = await readFile(new URL(`../.github/workflows/${workflow}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /Cache-Control/i, `${workflow}.yml: a rule for a whole folder`);
  }
});

test('writes no more rules than Cloudflare reads', () => {
  const paths = Array.from({ length: 150 }, (_, id) => worker(id));
  const headers = withKeptFiles('/*\n  A: b\n/a\n  A: c\n', paths);
  assert.equal(parseHeaders(headers).length, 100);
  assert.equal(effectiveHeaders(headers, `/${worker(0)}`).get('cache-control'), KEPT);
  assert.equal(effectiveHeaders(headers, `/${worker(97)}`).get('cache-control'), KEPT);
  assert.equal(effectiveHeaders(headers, `/${worker(98)}`).get('cache-control'), undefined);
});

test('keeps the files of builds from before static/', async (t) => {
  const { deploy } = await fixture(t, 'staging');
  const old = 'assets/index-abcdefgh.js';
  await deploy(1, 0, { extra: { [old]: 'old' } });
  assert.equal(await (await deploy(2, 1)).read(old), 'old');
});

test('staging ages builds from replacement and prunes complete builds under the file cap', async (t) => {
  const { deploy } = await fixture(t, 'staging');
  await deploy(1, 0);
  await deploy(2, 40);
  assert.deepEqual((await deploy(3, 64)).retained, [2, 1]);
  const four = await deploy(4, 65);
  assert.deepEqual(four.retained, [3, 2]);
  assert.deepEqual((await deploy(5, 66, { maxFiles: 11 })).retained, [4]);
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

test('lets an immutable URL gain or lose only its source map comment', async (t) => {
  const { deploy } = await fixture(t, 'staging');
  const script = 'static/kept-abcdefgh.js';
  const sheet = 'static/kept-abcdefgh.css';
  await deploy(1, 0, {
    extra: {
      [script]: 'export{a};\n\n//# sourceMappingURL=kept-abcdefgh.js.map\n',
      [sheet]: 'a{b:c}\n/*# sourceMappingURL=kept-abcdefgh.css.map */',
    },
  });
  const two = await deploy(2, 1, { extra: { [script]: 'export{a};\n', [sheet]: 'a{b:c}' } });
  assert.deepEqual(two.retained, [1]);
  await assert.rejects(
    deploy(3, 2, { extra: { [script]: 'export{b};\n', [sheet]: 'a{b:c}' } }),
    /Hashed asset collision at static\/kept-abcdefgh\.js/
  );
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
