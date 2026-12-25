// A call on a Dirac server whose call relay this device cannot reach
// (backend/host-server, calls `relay`, the default): the relay's UDP port not
// published, or blocked on the way. The server names its relay at an address
// where nothing answers (DIRAC_SERVER_TURN_HOST=127.0.0.2, while the relay
// listens on 127.0.0.1), so the frame's probe gets no address from it. The
// call must end within seconds of the join, saying why and what the owner
// can do, never connect another way, and leave nothing of the account in the
// room's call.
//
// It needs DIRAC_SERVER_BIN, DIRAC_SERVER_WEB, an account and
// DIRAC_TEST_RTC_FOCUS (a JWT service of a LiveKit SFU), as the
// `server-traffic` suite does; SERVER_TEST_PORT is the server's port (8099).

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import { allowCalls, device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
if (!homeserver || accounts.length < 1 || !binary || !focus) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER, DIRAC_TEST_RTC_FOCUS and an account in DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const port = Number(process.env.SERVER_TEST_PORT ?? 8099);
const PATIENCE = { timeout: 60_000 };
// The frame's probe waits 5 s for the relay; the rest is the frame loading
// and the call ending.
const WITHIN_MS = 15_000;

const rtc = await startRtcProxy({ homeserver, focus, port: 0, frontJwt: true });
const appHomeserver = `http://127.0.0.1:${rtc.port}`;
const server = await diracServer({
  binary,
  web,
  port,
  env: { DIRAC_SERVER_CALLS: 'relay', DIRAC_SERVER_TURN_HOST: '127.0.0.2' },
});
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const account = await device(homeserver, accounts[0]);
const errors = [];

try {
  await server.start();
  const roomId = await account.createRoom({ name: 'Relay out of reach', preset: 'private_chat' });
  await allowCalls(account, roomId);

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['microphone', 'camera'],
  });
  await context.route(
    (url) => url.pathname === '/config.json',
    (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [appHomeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
  );
  // Every peer connection any frame makes (kept in the app's page, which
  // outlives the call's frame), and whether one ever connected.
  await context.addInitScript(() => {
    const here = /** @type {any} */ (window);
    const top = /** @type {any} */ (window.top ?? window);
    top.__diracPeers ??= { connected: false, policies: [] };
    const Native = here.RTCPeerConnection;
    if (!Native) return;
    class Kept extends Native {
      constructor(given) {
        super(given);
        top.__diracPeers.policies.push(this.getConfiguration().iceTransportPolicy);
        this.addEventListener('connectionstatechange', () => {
          if (this.connectionState === 'connected') top.__diracPeers.connected = true;
        });
      }
    }
    here.RTCPeerConnection = Kept;
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message.split('\n')[0]));
  await keepLinkPreviewsOff(page);
  await page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);
  await signInToServer(page, server.base);
  await page.goto(`${server.base}/#/login/${encodeURIComponent(appHomeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, roomId);

  const button = page.getByTestId('room-call');
  await button.waitFor(PATIENCE);
  const joined = Date.now();
  await button.click(PATIENCE);
  const frame = page.locator('iframe[title="Call Embed"]');
  await frame.waitFor({ state: 'attached', ...PATIENCE });

  // The call ends and says why, naming the relay's port and the way out.
  const notice = page.getByTestId('call-relay-unreachable');
  await notice.waitFor({ timeout: WITHIN_MS });
  const took = Date.now() - joined;
  const text = await notice.innerText();
  const relayPort = text.match(/UDP port (\d+)/)?.[1];
  assert.match(text, /could not reach the Dirac server.s call relay/);
  assert.ok(relayPort && relayPort !== '3478', `no port of the server's relay in: ${text}`);
  assert.ok(text.includes(`${relayPort}/udp`), `no fix in: ${text}`);
  assert.match(text, /DIRAC_SERVER_CALLS=direct/);
  await frame.waitFor({ state: 'detached', ...PATIENCE });

  // Never another way: every peer connection the frame made (the probe, and
  // any of Element Call's before it ended) allowed the relay only, and none
  // connected.
  const peers = await page.evaluate(() => /** @type {any} */ (window).__diracPeers);
  assert.equal(peers.connected, false, 'a peer connection connected');
  assert.ok(peers.policies.length > 0, 'the frame made no probe');
  assert.ok(
    peers.policies.every((policy) => policy === 'relay'),
    `a peer connection allowed more than the relay: ${JSON.stringify(peers.policies)}`
  );

  // Nothing of the account stays in the room's call.
  await eventually(async () => {
    const state = await account.get(`/rooms/${encodeURIComponent(roomId)}/state`);
    return !state.some(
      (event) =>
        event.type === 'org.matrix.msc3401.call.member' &&
        event.state_key?.includes(account.userId) &&
        Object.keys(event.content ?? {}).length > 0
    );
  }, PATIENCE);

  // Join again: the same answer, from a fresh probe.
  await button.click(PATIENCE);
  await notice.waitFor({ state: 'detached', ...PATIENCE });
  await notice.waitFor({ timeout: WITHIN_MS });

  console.log(`the call said the relay was out of reach ${took} ms after the join`);
  assert.deepEqual(errors, [], 'the page threw');
  console.log('server-call-relay: all cases passed');
} catch (error) {
  console.log(server.log.join('').slice(-3000));
  throw error;
} finally {
  await browser.close();
  await server.stop();
  await rtc.close();
}
