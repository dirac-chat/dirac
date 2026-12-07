import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createMacDiscovery, macDiscovery } from './desktop-smoke/mac-discovery.mjs';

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
