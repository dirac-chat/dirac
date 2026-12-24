import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadConfigFromFile } from 'vite';
import { DUMP_LIMIT, perfDumpEndpoint } from '../../perfDumpEndpoint.mjs';

const root = resolve(import.meta.dirname, '../..');

test('the dev server is for this computer and serves the files of web/', async () => {
  const load = async () => {
    const { config } = await loadConfigFromFile(
      { command: 'serve', mode: 'development' },
      join(root, 'vite.config.js')
    );
    return config.server;
  };
  const given = process.env.TAURI_DEV_HOST;
  try {
    delete process.env.TAURI_DEV_HOST;
    assert.equal((await load()).host, '127.0.0.1');
    // The Tauri CLI names the address a phone reaches this computer at.
    process.env.TAURI_DEV_HOST = '192.0.2.1';
    const server = await load();
    assert.equal(server.host, '192.0.2.1');
    assert.deepEqual(server.fs.allow, ['.']);
  } finally {
    if (given === undefined) delete process.env.TAURI_DEV_HOST;
    else process.env.TAURI_DEV_HOST = given;
  }
});

test('the perf probe saves its dumps from a page of the server, up to a size', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'dirac-dumps-'));
  let handler;
  perfDumpEndpoint(folder).configureServer({ middlewares: { use: (use) => (handler = use) } });
  const server = createServer((req, res) => handler(req, res, () => res.writeHead(404).end()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => {
      server.close(done);
    });
    rmSync(folder, { recursive: true, force: true });
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const host = `127.0.0.1:${port}`;
  let count = 0;
  const send = (body, headers = {}, method = 'POST') =>
    new Promise((done, fail) => {
      count += 1;
      const address = `http://${host}/__perf/dump?label=${count}/b`;
      const sent = request(address, { method, headers }, (res) => {
        res.resume();
        done(res.statusCode);
      });
      sent.on('error', fail);
      sent.end(body);
    });

  assert.equal(await send('{"n":1}', { origin: `http://${host}` }), 200);
  assert.equal(await send('{"n":2}'), 200);
  for (const origin of ['http://example.org', 'http://127.0.0.1:1', 'null']) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await send('{}', { origin }), 403, origin);
  }
  assert.equal(await send('', {}, 'GET'), 405);
  assert.equal(await send(Buffer.alloc(DUMP_LIMIT + 1)), 413);
  const files = readdirSync(folder);
  assert.equal(files.length, 2);
  assert.ok(files.every((name) => /-[12]_b\.json$/.test(name)));
  assert.deepEqual(files.map((name) => readFileSync(join(folder, name), 'utf8')).sort(), [
    '{"n":1}',
    '{"n":2}',
  ]);
});
