import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { startRtcProxy } from './rtcProxy.mjs';

test('the sync proxy preserves the homeserver’s advertised call transport', async (t) => {
  const transport = { type: 'livekit', livekit_service_url: 'https://calls.example.org' };
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        'm.homeserver': { base_url: 'https://matrix.example.org' },
        'org.matrix.msc4143.rtc_foci': [transport],
      })
    );
  });
  t.after(() => upstream.close());
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string');
  const proxy = await startRtcProxy({
    homeserver: `http://127.0.0.1:${upstreamAddress.port}`,
    focus: undefined,
    port: 0,
  });
  t.after(proxy.close);

  const address = `http://127.0.0.1:${proxy.port}`;
  const discovery = await fetch(`${address}/.well-known/matrix/client`).then((reply) =>
    reply.json()
  );
  assert.deepEqual(discovery, {
    'm.homeserver': { base_url: address },
    'org.matrix.msc4143.rtc_foci': [transport],
  });
});

test('canceling a forwarded sync closes the homeserver request', { timeout: 5000 }, async (t) => {
  /** @type {() => void} */
  let markStarted = () => {};
  /** @type {() => void} */
  let markClosed = () => {};
  const started = new Promise((resolve) => {
    markStarted = () => resolve(undefined);
  });
  const closed = new Promise((resolve) => {
    markClosed = () => resolve(undefined);
  });
  const upstream = createServer((request, response) => {
    request.once('end', markStarted);
    response.once('close', markClosed);
    request.resume();
  });
  t.after(() => {
    upstream.close();
    upstream.closeAllConnections();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string');
  const proxy = await startRtcProxy({
    homeserver: `http://127.0.0.1:${upstreamAddress.port}`,
    focus: undefined,
    port: 0,
  });
  t.after(proxy.close);

  const controller = new AbortController();
  const sync = '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync';
  const request = fetch(`http://127.0.0.1:${proxy.port}${sync}`, {
    method: 'POST',
    body: '{}',
    signal: controller.signal,
  });
  const aborted = assert.rejects(request, { name: 'AbortError' });
  await started;
  controller.abort();
  await aborted;
  await closed;
});
