import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isReserved, keepToOwnHosts, refusingProxy } from './ownHosts.mjs';

const tests = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('every suite that opens a browser is kept to its own hosts', () => {
  const guard = path.join(tests, 'support/ownHosts.mjs');
  const known = new Map();
  /** Whether a module loads the guard, itself or by what it loads. */
  const kept = (file) => {
    if (file === guard) return true;
    if (known.has(file)) return known.get(file);
    known.set(file, false);
    const text = readFileSync(file, 'utf8');
    const loads = [...text.matchAll(/^(?:import|export)\b[^;]*?['"](\.[^'"]+\.mjs)['"]/gm)];
    const found = loads.some(([, one]) => kept(path.resolve(path.dirname(file), one)));
    known.set(file, found);
    return found;
  };
  const open =
    /\.(?:launch|connect|launchPersistentContext)\(|open[A-Za-z]*Browser\(|launch[A-Za-z]*Browser\(/;
  const loose = readdirSync(tests)
    .filter((name) => name.endsWith('.browser.mjs'))
    .map((name) => path.join(tests, name))
    .filter((file) => open.test(readFileSync(file, 'utf8')) && !kept(file));
  assert.deepEqual(
    loose.map((file) => path.basename(file)),
    [],
    "import './support/ownHosts.mjs' first in these"
  );
});

test('the proxy lets nothing through and names the host', async () => {
  const told = [];
  const { hostname, port } = new URL(await refusingProxy((host) => told.push(host)));
  await assert.rejects(
    new Promise((resolve, reject) => {
      http.get({ hostname, port, path: 'http://matrix.example/a?b' }, resolve).on('error', reject);
    })
  );
  const answer = await new Promise((resolve) => {
    const socket = net.connect(Number(port), hostname);
    socket.once('data', (data) => resolve(String(data)));
    socket.write('CONNECT secure.example:443 HTTP/1.1\r\n\r\n');
  });
  assert.match(answer, /^HTTP\/1\.1 403 /);
  assert.deepEqual(told, ['matrix.example', 'secure.example']);
});

test('only names kept for examples and tests may be asked for', () => {
  const reserved = ['example.org', 'cdn.example.com', 'synapse.harness.test', 'gone.invalid'];
  assert.deepEqual(reserved.filter(isReserved), reserved);
  const others = ['matrix.org', 'notexample.org', 'example.org.net', 'mytest', 'dirac.chat'];
  assert.deepEqual(others.filter(isReserved), []);
});

test('every context goes by the proxy, unless the suite has one of its own', async () => {
  const contexts = [];
  /** @returns {any} */
  const engine = () => {
    const newContext = async (options) => {
      contexts.push(options);
      return { route: async () => undefined };
    };
    const browser = async () => ({ newContext });
    return {
      name: () => 'chromium',
      launch: browser,
      connect: browser,
      launchPersistentContext: (_folder, options) => newContext(options),
    };
  };
  const one = engine();
  keepToOwnHosts([one], async () => 'http://127.0.0.1:1', ['127.0.0.1']);
  const proxy = { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' };
  await (await one.launch()).newContext();
  await (await one.connect('ws://127.0.0.1')).newContext({ locale: 'de' });
  await one.launchPersistentContext('', { headless: true });
  assert.deepEqual(contexts.splice(0), [
    { proxy },
    { locale: 'de', proxy },
    { headless: true, proxy },
  ]);

  await (await one.launch({ args: ['--proxy-server=http://127.0.0.1:2'] })).newContext();
  await (await one.launch()).newContext({ proxy: { server: 'own' } });
  assert.deepEqual(contexts, [undefined, { proxy: { server: 'own' } }]);
});

test('in WebKit the page itself is given the config a suite puts in place', async () => {
  const [scripts, routes, exposed] = [[], [], []];
  /** @type {any} */
  const context = {
    addInitScript: async (script) => scripts.push(script),
    exposeFunction: async (name, answer) => exposed.push({ name, answer }),
    route: async (url) => routes.push(url),
  };
  const webkit = {
    name: () => 'webkit',
    launch: async () => ({ newContext: async () => context }),
    connect: async () => undefined,
    launchPersistentContext: async () => context,
  };
  keepToOwnHosts([webkit], async () => 'http://127.0.0.1:1');
  const opened = await (await webkit.launch()).newContext();
  const rooms = [];
  await opened.route('**/config.json', (route) => route.fulfill({ json: { rooms: [...rooms] } }));
  await opened.route('**/other.json', () => undefined);
  assert.equal(scripts.length, 1);
  const [{ name, answer }, ...more] = exposed;
  assert.deepEqual([name, more], ['suiteConfig', []]);
  // The suite is asked each time, and says what is so by then.
  assert.deepEqual(await answer(), { rooms: [] });
  rooms.push('!harbor');
  assert.deepEqual(await answer(), { rooms: ['!harbor'] });
  assert.deepEqual(routes, ['**/config.json', '**/other.json']);
});
