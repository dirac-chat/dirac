// Calls between two accounts of the real app against a real homeserver, with
// real media: each account in a browser profile of its own, with the fake
// camera and microphone Chromium offers. One starts a call in a room, the
// other sees it and joins, both get the other's audio and video, and both
// hang up. It needs what the `app` suite needs, two accounts, and a LiveKit
// SFU with its JWT service.
//
// The JWT service comes from the homeserver (`/rtc/transports`), or from
// DIRAC_TEST_RTC_FOCUS, the address of a JWT service: a small proxy in front
// of the homeserver then answers `/rtc/transports` with it and passes
// everything else on. Without either, the suite checks that a call cannot be
// started and says why.

import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const proxyPort = Number(process.env.CALL_TEST_PROXY_PORT ?? 8301);
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const MEMBER = 'org.matrix.msc3401.call.member';

/**
 * The homeserver as the app sees it: with DIRAC_TEST_RTC_FOCUS, a proxy that
 * offers that JWT service as the homeserver's only call transport.
 */
const startProxy = () =>
  new Promise((resolve, reject) => {
    const upstream = new URL(homeserver);
    const transports = [{ type: 'livekit', livekit_service_url: focus }];
    const server = http.createServer((request, response) => {
      const path = request.url ?? '/';
      const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      };
      // Sign-in reads the homeserver's address from here: it stays the
      // proxy's, and the old way of finding a JWT service finds ours too.
      if (path.startsWith('/.well-known/matrix/client')) {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            'm.homeserver': { base_url: `http://127.0.0.1:${proxyPort}` },
            'org.matrix.msc4143.rtc_foci': transports,
          })
        );
        return;
      }
      if (path.startsWith('/_matrix/client/v1/rtc/transports')) {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ transports }));
        return;
      }
      if (path.startsWith('/_matrix/client/unstable/org.matrix.msc4143/rtc/transports')) {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ rtc_transports: transports }));
        return;
      }
      const forward = http.request(
        {
          host: upstream.hostname,
          port: upstream.port,
          method: request.method,
          path,
          headers: { ...request.headers, host: upstream.host },
        },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        }
      );
      forward.on('error', () => {
        response.writeHead(502);
        response.end();
      });
      request.pipe(forward);
    });
    server.on('error', reject);
    server.listen(proxyPort, '127.0.0.1', () => resolve(server));
  });

const proxy = focus ? await startProxy() : undefined;
const appHomeserver = proxy ? `http://127.0.0.1:${proxyPort}` : homeserver;
const loginUrl = `${base}/#/login/${encodeURIComponent(appHomeserver)}/`;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});

const errors = [];

/** A browser profile of its own for one account, signed in. */
const signIn = async (account, userId) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['microphone', 'camera'],
  });
  // The app's own config (not Element Call's, beside its index.html): the
  // test homeserver is its only one.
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
  // Calls start with the camera on, so that video goes both ways too.
  await context.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  const page = await context.newPage();
  const lines = [];
  page.on('pageerror', (error) => errors.push(`${userId}: ${error.message}`));
  page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return { context, page, lines };
};

/** What Element Call shows inside the call: its media elements, live or not. */
const callMedia = (page) =>
  page
    .frameLocator('iframe[title="Call Embed"]')
    .locator('body')
    .evaluate(() => {
      const live = (element) =>
        element.srcObject instanceof MediaStream &&
        element.srcObject.getTracks().some((track) => track.readyState === 'live');
      const videos = [...document.querySelectorAll('video')];
      const audios = [...document.querySelectorAll('audio')];
      return {
        playingVideos: videos.filter((video) => live(video) && video.videoWidth > 0).length,
        liveAudios: audios.filter(live).length,
      };
    })
    .catch(() => ({ playingVideos: 0, liveAudios: 0 }));

const results = {
  server: homeserver.replace(/^https?:\/\//, ''),
  focus: focus ? 'test' : 'homeserver',
};

const run = async (sessions) => {
  const caller = await device(homeserver, accounts[0]);
  const callee = await device(homeserver, accounts[1]);

  const roomId = await caller.createRoom({
    name: 'Call corner',
    preset: 'private_chat',
    invite: [callee.userId],
    // As Dirac creates rooms: every member may join a call.
    power_level_content_override: { events: { [MEMBER]: 0 } },
  });
  await callee.join(roomId);
  await caller.send(roomId, 'ready when you are');

  // The call memberships someone holds in the room (an empty one is a leave).
  const membership = async (who) => {
    const state = await caller.get(`/rooms/${encodeURIComponent(roomId)}/state`);
    return state.filter(
      (each) =>
        each.type === MEMBER &&
        (each.state_key === who.userId || each.state_key.startsWith(`_${who.userId}_`)) &&
        Object.keys(each.content ?? {}).length > 0
    );
  };

  const [one, two] = await Promise.all([
    signIn(accounts[0], caller.userId),
    signIn(accounts[1], callee.userId),
  ]);
  sessions.push(one, two);

  const openRoom = async ({ page }) => {
    await page.locator(`[data-room-id="${roomId}"]`).getByText('Call corner').click(PATIENCE);
    await page.getByTestId('timeline').getByText('ready when you are').waitFor(PATIENCE);
  };
  await openRoom(one);
  await openRoom(two);

  const callButton = (page) => page.getByTestId('room-call');

  // Without a call transport the button says why it cannot call.
  if ((await callButton(one.page).isDisabled()) && !focus) {
    await callButton(one.page).hover();
    await one.page.getByText('Your homeserver does not support calling').waitFor(PATIENCE);
    results.call = 'no transport';
    return;
  }

  // The first account starts the call. It connects once the homeserver took
  // its call membership.
  await callButton(one.page).click(PATIENCE);
  await one.page.locator('iframe[title="Call Embed"]').waitFor({ state: 'attached', ...PATIENCE });
  await eventually(async () => (await membership(caller)).length === 1, PATIENCE);
  // The call bar shows the room and the one person in it.
  await one.page.getByText('1 Live').waitFor(PATIENCE);

  // The second account sees the call going on in the room, and joins it.
  await eventually(
    async () => (await callButton(two.page).getAttribute('aria-label')) === 'Join Call',
    PATIENCE
  );
  await callButton(two.page).click();
  await eventually(async () => (await membership(callee)).length === 1, PATIENCE);
  await one.page.getByText('2 Live').waitFor(PATIENCE);
  await two.page.getByText('2 Live').waitFor(PATIENCE);

  // Real media both ways: each plays the other's video next to its own, and
  // hears the other.
  const both = await eventually(
    async () => {
      const [a, b] = await Promise.all([callMedia(one.page), callMedia(two.page)]);
      return a.playingVideos >= 2 && b.playingVideos >= 2 && a.liveAudios >= 1 && b.liveAudios >= 1
        ? { caller: a, callee: b }
        : undefined;
    },
    { timeout: 60_000, every: 1_000 }
  );
  results.media = both;

  // The first account hangs up from the call bar; the second stays.
  await one.page.getByRole('button', { name: 'End', exact: true }).first().click();
  await eventually(async () => (await membership(caller)).length === 0, PATIENCE);
  await one.page
    .locator('iframe[title="Call Embed"]')
    .waitFor({ state: 'detached', timeout: 30_000 });
  await two.page.getByText('1 Live').waitFor(PATIENCE);
  // The room is back to its chat for the one who left, with the call still
  // going on there.
  await one.page.getByTestId('timeline').waitFor(PATIENCE);
  await eventually(
    async () => (await callButton(one.page).getAttribute('aria-label')) === 'Join Call',
    PATIENCE
  );

  // The second leaves too, and the call is over.
  await two.page.getByRole('button', { name: 'End', exact: true }).first().click();
  await eventually(async () => (await membership(callee)).length === 0, PATIENCE);
  await eventually(
    async () => (await callButton(one.page).getAttribute('aria-label')) === 'Start Call',
    PATIENCE
  );
  results.call = 'start, join, media, leave';

  assert.deepEqual(errors, []);
};

const sessions = [];
try {
  try {
    await run(sessions);
  } catch (error) {
    // What each page showed when a step failed says more than the failure.
    await Promise.all(
      sessions.map(async (session, index) => {
        const text = await session.page.evaluate(() => document.body.innerText).catch(() => '');
        console.error(`PAGE ${index + 1} ${session.page.url()}: ${text.slice(0, 1200)}`);
        console.error(`CONSOLE ${index + 1}: ${session.lines.slice(-20).join(' | ')}`);
        if (process.env.CALL_TEST_SCREENSHOTS) {
          await session.page
            .screenshot({ path: `${process.env.CALL_TEST_SCREENSHOTS}/call-${index + 1}.png` })
            .catch(() => undefined);
        }
      })
    );
    console.error(`ERRORS: ${JSON.stringify(errors)}`);
    throw error;
  }
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
  proxy?.close();
}
