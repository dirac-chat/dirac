import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createMacDiscovery, macDiscovery } from './desktop-smoke/mac-discovery.mjs';
import { findControl, resetFixtureSession } from './desktop-smoke/controls.mjs';
import { mediaDimensions } from './desktop-smoke/media-probe.mjs';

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

test('Desktop media smoke requires decoded pixels from a displayed attachment', () => {
  const displayed = {
    currentSrc: 'http://dirac-media.localhost/fixture',
    getBoundingClientRect: () => ({ width: 64, height: 64 }),
    naturalWidth: 64,
    naturalHeight: 64,
  };
  const images = [
    { ...displayed, currentSrc: 'data:image/png;base64,placeholder' },
    { ...displayed, getBoundingClientRect: () => ({ width: 0, height: 0 }) },
    { ...displayed, naturalHeight: 0 },
  ];
  const document = {
    querySelectorAll: (selector) => selector === 'img[alt="Smoke image.png"]' ? images : [],
  };
  const measure = () => runInNewContext(`(${mediaDimensions.toString()})()`, { document });
  assert.equal(measure().image, null);
  images.push(displayed);
  assert.deepEqual(Array.from(measure().image), [64, 64]);
});
