import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { effectiveHeaders, parseHeaders } from '../web/deploymentHeaders.mjs';
import { headersProblem } from './check-web-dist.mjs';
import { RULE_LIMIT } from './web-asset-headers.mjs';

const script = fileURLToPath(new URL('./web-asset-headers.mjs', import.meta.url));

function build(t, assets) {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-asset-headers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'));
  copyFileSync(new URL('../web/public/_headers', import.meta.url), join(dir, '_headers'));
  writeFileSync(join(dir, 'index.html'), '<script src="/assets/index-abcdefgh.js"></script>');
  for (const [name, size] of Object.entries(assets)) writeFileSync(join(dir, 'assets', name), 'x'.repeat(size));
  const output = execFileSync(process.execPath, [script, dir], { encoding: 'utf8' });
  const headers = readFileSync(join(dir, '_headers'), 'utf8');
  return { output, headers, cache: (path) => effectiveHeaders(headers, path).get('cache-control') };
}

test('browsers keep each asset of the build for good, and no other name', (t) => {
  const { headers, cache, output } = build(t, {
    'index-abcdefgh.js': 1, 'index-abcdefgh.js.map': 1, 'client_bg-Ab_-1234.wasm': 9, 'plain.js': 1,
  });
  const forGood = 'public, max-age=31536000, immutable';
  assert.equal(cache('/assets/index-abcdefgh.js'), forGood);
  assert.equal(cache('/assets/client_bg-Ab_-1234.wasm'), forGood);
  for (const path of ['/', '/assets/', '/assets/index-ijklmnop.js', '/assets/index-abcdefgh.js.map', '/assets/index-abcdefgh.jsx',
    '/assets/plain.js', '/home/assets/index-abcdefgh.js']) {
    assert.equal(cache(path), undefined, path);
  }
  assert.equal(cache('/web-build.json'), 'no-store');
  assert.equal(headersProblem(headers), undefined);
  assert.equal(output, 'Browsers keep 2 assets for good.\n');
});

test('with more assets than Cloudflare takes rules, the page\'s own and the largest are kept', (t) => {
  const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`chunk-${String(i).padStart(8, '0')}.js`, i + 2]));
  const { headers, cache, output } = build(t, { ...many, 'index-abcdefgh.js': 1 });
  assert.ok(parseHeaders(headers).length < RULE_LIMIT);
  assert.ok(cache('/assets/index-abcdefgh.js'));
  assert.ok(cache('/assets/chunk-00000119.js'));
  assert.equal(cache('/assets/chunk-00000000.js'), undefined);
  assert.match(output, /::warning::No room in _headers for \d+ assets, .*assets\/chunk-00000000\.js/);
});

test('both builds for a deployment let browsers keep their assets in this way alone', () => {
  for (const [name, job] of [['web', 'npm run build --prefix web'], ['release', 'npm run build --prefix web']]) {
    const text = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\/assets\/\*|max-age/, name);
    const built = text.indexOf(`          ${job}\n`);
    const kept = text.indexOf('          node scripts/web-asset-headers.mjs\n');
    assert.ok(built > 0 && kept > built, name);
    assert.ok(kept < text.indexOf('node scripts/check-web-dist.mjs\n'), name);
  }
  const web = readFileSync(new URL('../.github/workflows/web.yml', import.meta.url), 'utf8');
  assert.match(web, /^      - scripts\/web-asset-headers\.mjs$/m);
});
