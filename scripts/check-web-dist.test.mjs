import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkWebDist,
  FILE_LIMIT,
  filesBySize,
  headersProblem,
  largest,
  MiB,
  sizeProblem,
} from './check-web-dist.mjs';

const dist = () => {
  const dir = mkdtempSync(join(tmpdir(), 'web-dist-'));
  mkdirSync(join(dir, 'assets/deep'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), 'x'.repeat(10));
  writeFileSync(join(dir, 'assets/app.js'), 'x'.repeat(300));
  writeFileSync(join(dir, 'assets/deep/module.wasm'), 'x'.repeat(2000));
  return dir;
};

test('the limit stays under what Cloudflare Workers accepts for one file', () => {
  assert.ok(FILE_LIMIT < 25 * MiB);
  assert.equal(FILE_LIMIT, 24 * MiB);
});

test('lists every file under the directory, largest first', () => {
  const dir = dist();
  try {
    assert.deepEqual(filesBySize(dir), [
      { path: join('assets', 'deep', 'module.wasm'), bytes: 2000 },
      { path: join('assets', 'app.js'), bytes: 300 },
      { path: 'index.html', bytes: 10 },
    ]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('names each file over the limit, its size and the limit', () => {
  const files = [
    { path: 'assets/backend.wasm', bytes: 29_252_992 },
    { path: 'assets/index.js.map', bytes: 30_000_000 },
    { path: 'index.html', bytes: 10 },
  ];
  const problem = sizeProblem(files);
  assert.match(
    problem,
    /^assets\/backend\.wasm is 27\.90 MiB \(29252992 bytes\), over the 24\.00 MiB a deployed file may weigh\./
  );
  assert.match(problem, /\nassets\/index\.js\.map is 28\.61 MiB \(30000000 bytes\)/);
  assert.doesNotMatch(problem, /index\.html/);
  assert.match(problem, /Cloudflare Workers, which refuses any file over 25 MiB/);
  assert.equal(sizeProblem([{ path: 'a', bytes: FILE_LIMIT }]), undefined);
  assert.match(sizeProblem([{ path: 'a', bytes: FILE_LIMIT + 1 }]), /^a is 24\.00 MiB/);
});

test('prints the five largest files when every file passes', () => {
  const files = [7, 6, 5, 4, 3, 2, 1].map((n) => ({ path: `f${n}`, bytes: n * MiB }));
  const lines = largest(files).split('\n');
  assert.equal(lines[0], 'The 5 largest files (the limit is 24.00 MiB each):');
  assert.equal(lines.length, 6);
  assert.match(lines[1], /^ {2}f7 +7\.00 MiB +7340032 bytes$/);
  assert.match(lines[5], /^ {2}f3 /);
});

test('passes a build that fits and refuses one that does not', () => {
  const dir = dist();
  writeFileSync(join(dir, '_headers'), readFileSync(new URL('../web/public/_headers', import.meta.url)));
  try {
    assert.match(checkWebDist(dir), /module\.wasm/);
    writeFileSync(join(dir, 'assets/huge.wasm'), Buffer.alloc(FILE_LIMIT + 1));
    assert.throws(() => checkWebDist(dir), /huge\.wasm is 24\.00 MiB \(25165825 bytes\)/);
  } finally {
    rmSync(dir, { recursive: true });
  }
  assert.throws(
    () => checkWebDist(join(dir, 'gone')),
    /empty or missing: build the web client first/
  );
});

test('the deployed client may not be shown in another site\'s frame', () => {
  const shipped = readFileSync(new URL('../web/public/_headers', import.meta.url), 'utf8');
  assert.equal(headersProblem(shipped), undefined);
  // What the deployment adds stays compatible.
  assert.equal(
    headersProblem(`${shipped}/assets/*\n  Cache-Control: immutable\n/*\n  X-Robots-Tag: noindex\n`),
    undefined
  );
  assert.match(headersProblem(undefined), /_headers is missing/);
  assert.match(
    headersProblem("/assets/*\n  Content-Security-Policy: frame-ancestors 'none'\n"),
    /does not send Content-Security-Policy: frame-ancestors 'none', X-Frame-Options: DENY/
  );
  assert.match(
    headersProblem("/*\n  Content-Security-Policy: frame-ancestors 'none'\n  X-Frame-Options: DENY\n"),
    /X-Content-Type-Options: nosniff for/
  );
  const dir = dist();
  try {
    writeFileSync(join(dir, '_headers'), '/assets/*\n  Cache-Control: immutable\n');
    assert.throws(() => checkWebDist(dir), /does not send/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
