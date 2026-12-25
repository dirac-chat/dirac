// A call between two accounts of the real app with real media, where one
// side's call service (JWT service) is of the older kind, which answers
// `/sfu/get` only: Element Call 0.29 asks a participant's service for media
// at `/get_token` only, and Dirac's script in its frame
// (web/element-call/legacy-jwt.js) offers the same token at `/sfu/get` when
// that gives nothing. Each account signs in through a proxy of its own that
// offers one call transport: the first a current JWT service (through the
// proxy, which lists what it is asked), the second the older one
// (`support/legacyJwt.mjs`), on separate LiveKit rooms of the same LiveKit.
// Both must see and hear the other, the older service must have been asked
// at `/get_token` first, and the current one must not have been asked at
// `/sfu/get` for the other side. A token request of the frame that is
// redirected elsewhere must not reach that place.
//
// With CALL_TEST_NO_SCRIPT=1 the frame loads without Dirac's script, as
// Element Call 0.29 is: the first account must then get no media from the
// second (the negative control).
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two)  the homeserver and accounts
//   DIRAC_TEST_RTC_FOCUS        the current JWT service
//   CALL_TEST_LIVEKIT           the LiveKit both services give tokens for (ws://)
//   CALL_TEST_LIVEKIT_KEY, CALL_TEST_LIVEKIT_SECRET  its API key and secret
//   CALL_TEST_PORT_BASE         five free ports from here (default 8693)
//   BACKEND_TEST_URL            the app (default http://127.0.0.1:8096)
//   DIRAC_SERVER_BIN            each account on a Dirac server of its own
//                               (backend/host-server) serving DIRAC_SERVER_WEB,
//                               on CALL_TEST_SERVER_PORT (default 8098) and the next

import assert from 'node:assert/strict';
import http from 'node:http';
import { resolve as resolvePath } from 'node:path';
import { chromium } from 'playwright-core';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import { allowCalls, device, eventually } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { startLegacyJwt } from './support/legacyJwt.mjs';
import { report, scrubber } from './support/scrub.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const livekit = process.env.CALL_TEST_LIVEKIT;
const key = process.env.CALL_TEST_LIVEKIT_KEY;
const secret = process.env.CALL_TEST_LIVEKIT_SECRET;
const portBase = Number(process.env.CALL_TEST_PORT_BASE ?? 8693);
const withoutScript = process.env.CALL_TEST_NO_SCRIPT === '1';
if (!homeserver || accounts.length < 2 || !focus || !livekit || !key || !secret) {
  console.log('skipped: needs a homeserver, two accounts, a JWT service and its LiveKit');
  process.exit(1);
}
const { scrub, learn } = scrubber(homeserver);
learn(focus);
learn(livekit);

const PATIENCE = { timeout: 60_000 };
const MEMBER = 'org.matrix.msc3401.call.member';

const serverBinary = process.env.DIRAC_SERVER_BIN;
const serverPort = Number(process.env.CALL_TEST_SERVER_PORT ?? 8098);
const servers = serverBinary
  ? await Promise.all(
      [0, 1].map((index) =>
        diracServer({
          binary: serverBinary,
          web: resolvePath(process.env.DIRAC_SERVER_WEB ?? 'dist'),
          port: serverPort + index,
        })
      )
    )
  : [];
await Promise.all(servers.map((server) => server.start()));

const current = await startRtcProxy({ homeserver, focus, port: portBase, frontJwt: true });
const older = await startLegacyJwt({
  port: portBase + 2,
  homeserver,
  livekit,
  key,
  secret,
});
const olderProxy = await startRtcProxy({ homeserver, focus: older.url, port: portBase + 1 });

// Where a redirected token request would go, and the service that redirects
// it there: the redirecting one must be reached, the second origin must
// receive nothing.
const elsewhere = [];
const redirected = [];
const elsewhereServer = http.createServer((request, response) => {
  elsewhere.push(`${request.method} ${request.url}`);
  response.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
  response.end('{}');
});
const redirecting = http.createServer((request, response) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
  redirected.push(`${request.method} ${request.url}`);
  if (request.method === 'OPTIONS') {
    response.writeHead(204, cors);
    response.end();
    return;
  }
  response.writeHead(307, { ...cors, Location: `http://127.0.0.1:${portBase + 4}${request.url}` });
  response.end();
});
const listen = (server, port) =>
  new Promise((resolve) => {
    server.listen(port, '127.0.0.1', resolve);
  });
await Promise.all([listen(elsewhereServer, portBase + 4), listen(redirecting, portBase + 3)]);

const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const errors = [];

/** A browser profile of its own for one account, signed in through `through`. */
const signIn = async (account, userId, through, index) => {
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
          homeserverList: [through],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
  );
  if (withoutScript) {
    await context.route(
      (url) => url.pathname.endsWith('/element-call/legacy-jwt.js'),
      (route) => route.fulfill({ contentType: 'text/javascript', body: '' })
    );
  }
  await context.addInitScript(
    ([name, value]) => window.localStorage.setItem(name, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  const page = await context.newPage();
  const lines = [];
  page.on('pageerror', (error) => errors.push(`${userId}: ${error.message}`));
  page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  if (servers[index]) await signInToServer(page, servers[index].base);
  await page.goto(`${servers[index]?.base ?? base}/#/login/${encodeURIComponent(through)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return { context, page, lines };
};

const frameBody = (page) => page.frameLocator('iframe[title="Call Embed"]').locator('body');

/**
 * The other side's media as Element Call plays it: how many remote videos
 * advance (their decoded frames go up over a second), and how loud the
 * loudest remote audio is over two seconds; with `ok` when the frame could
 * be measured at all, and `local`, how many of its own camera's videos play.
 */
const remoteMedia = (page) =>
  frameBody(page)
    .evaluate(async () => {
      const live = (element) =>
        element.srcObject instanceof MediaStream &&
        element.srcObject.getTracks().some((track) => track.readyState === 'live');
      // The local camera is Chromium's fake device, named so.
      const own = (video) =>
        video.srcObject instanceof MediaStream &&
        video.srcObject.getVideoTracks().some((track) => track.label.includes('fake'));
      const local = [...document.querySelectorAll('video')].filter(
        (video) => live(video) && video.videoWidth > 0 && own(video)
      ).length;
      const remote = [...document.querySelectorAll('video')].filter(
        (video) =>
          live(video) &&
          video.videoWidth > 0 &&
          video.srcObject instanceof MediaStream &&
          !video.srcObject.getVideoTracks().some((track) => track.label.includes('fake'))
      );
      const frames = () =>
        remote.map((video) => video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0);
      const before = frames();
      const streams = [...document.querySelectorAll('audio')].flatMap((audio) =>
        audio.srcObject instanceof MediaStream && audio.srcObject.getAudioTracks().length > 0
          ? [audio.srcObject]
          : []
      );
      let loudest = 0;
      if (streams.length > 0) {
        const context = new AudioContext();
        await context.resume();
        const analysers = streams.map((stream) => {
          const analyser = context.createAnalyser();
          analyser.fftSize = 2048;
          context.createMediaStreamSource(stream).connect(analyser);
          return analyser;
        });
        const samples = new Float32Array(2048);
        for (let i = 0; i < 40; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => {
            setTimeout(resolve, 50);
          });
          analysers.forEach((analyser) => {
            analyser.getFloatTimeDomainData(samples);
            const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
            loudest = Math.max(loudest, rms);
          });
        }
        await context.close();
      } else {
        await new Promise((resolve) => {
          setTimeout(resolve, 2000);
        });
      }
      const after = frames();
      return {
        ok: true,
        local,
        advancing: after.filter((count, index) => count > before[index]).length,
        loudest,
      };
    })
    .catch((error) => ({ ok: false, local: 0, advancing: 0, loudest: 0, error: String(error) }));

const results = { script: withoutScript ? 'left out' : 'loaded' };

const run = async (sessions) => {
  const caller = await device(homeserver, accounts[0]);
  const callee = await device(homeserver, accounts[1]);
  const roomId = await caller.createRoom({
    name: 'Old service corner',
    preset: 'private_chat',
    invite: [callee.userId],
  });
  await allowCalls(caller, roomId);
  await callee.join(roomId);
  await caller.send(roomId, 'ready when you are');
  const joined = async (who) => {
    const state = await caller.get(`/rooms/${encodeURIComponent(roomId)}/state`);
    return state.some(
      (each) =>
        each.type === MEMBER &&
        each.state_key.startsWith(`_${who.userId}_`) &&
        Object.keys(each.content ?? {}).length > 0
    );
  };

  const [one, two] = await Promise.all([
    signIn(accounts[0], caller.userId, `http://127.0.0.1:${portBase}`, 0),
    signIn(accounts[1], callee.userId, `http://127.0.0.1:${portBase + 1}`, 1),
  ]);
  sessions.push(one, two);
  // The first side's token requests to the older service at `/get_token`,
  // as its own browser makes them (the service sees both sides alike).
  let callerAsked = 0;
  one.context.on('request', (request) => {
    if (request.url() === `${older.url}/get_token`) callerAsked += 1;
  });
  for (const { page } of [one, two]) {
    // eslint-disable-next-line no-await-in-loop
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText('Old service corner')
      .click(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await page.getByTestId('timeline').getByText('ready when you are').waitFor(PATIENCE);
  }

  // The first starts the call on the current service, the second joins it
  // on the older one.
  await one.page.getByTestId('room-call').click(PATIENCE);
  await eventually(() => joined(caller), PATIENCE);
  await eventually(
    async () =>
      (await two.page.getByTestId('room-call').getAttribute('aria-label')) === 'Join Call',
    PATIENCE
  );
  await two.page.getByTestId('room-call').click();
  await eventually(() => joined(callee), PATIENCE);

  // The packaged frame loads the script before Element Call's module.
  const loaded = await frameBody(one.page).evaluate(() => {
    const scripts = [...document.querySelectorAll('script[src]')].map((each) =>
      each.getAttribute('src')
    );
    return scripts.indexOf('./legacy-jwt.js') === 0 && scripts.length > 1;
  });
  assert.equal(loaded, true, 'the frame loads legacy-jwt.js first');

  // Each side's device as its frame knows it (the browser's own sign-in,
  // not the helper's).
  const frameDevice = (page) =>
    frameBody(page).evaluate(() => new URLSearchParams(window.location.search).get('deviceId'));
  const callerDevice = await frameDevice(one.page);
  const calleeDevice = await frameDevice(two.page);
  if (withoutScript) {
    // Element Call 0.29 as it is: the second side publishes on the older
    // service (LiveKit has it in that service's room, with its tracks), and
    // the first, whose own call runs and which has asked the older service
    // for a token at `/get_token`, gets nothing of it for 45 s after.
    const calleeIdentity = `${callee.userId}:${calleeDevice}`;
    const inRoom = await eventually(
      async () =>
        (
          await older.participants(roomId)
        ).find(
          (each) =>
            each.identity === calleeIdentity &&
            (each.state === 'ACTIVE' || each.state === 2) &&
            each.tracks > 0
        ),
      { timeout: 90_000, every: 1_000 }
    );
    // The first side's frame asked: without that, the window below would
    // prove nothing.
    await eventually(async () => callerAsked > 0, { timeout: 90_000, every: 500 });
    const sampled = [];
    const until = Date.now() + 45_000;
    while (Date.now() < until) {
      // eslint-disable-next-line no-await-in-loop
      const heard = await remoteMedia(one.page);
      assert.equal(heard.ok, true, `the caller's frame could not be measured: ${heard.error}`);
      assert.ok(heard.local >= 1, "the caller's own camera does not play: its call is not running");
      assert.equal(heard.advancing, 0, 'video came through without the script');
      assert.ok(heard.loudest <= 0.005, 'sound came through without the script');
      sampled.push(heard);
    }
    assert.ok(sampled.length >= 10, `only ${sampled.length} samples`);
    assert.equal(
      older.requests.filter((each) => each.device === callerDevice).length,
      0,
      'the first side asked the older service at /sfu/get'
    );
    results.media = `none from the older service in ${sampled.length} samples, as expected without the script`;
    results.callee = `in the older service's room with ${inRoom.tracks} tracks`;
    return;
  }

  // Both see and hear the other.
  const both = await eventually(
    async () => {
      const [a, b] = await Promise.all([remoteMedia(one.page), remoteMedia(two.page)]);
      return a.advancing >= 1 && b.advancing >= 1 && a.loudest > 0.005 && b.loudest > 0.005
        ? { caller: a, callee: b }
        : undefined;
    },
    { timeout: 90_000, every: 1_000 }
  );
  results.media = both;

  // At the older service: the first side tried `/get_token` (the browser's
  // check of the route, which the service does not answer), then
  // `/sfu/get` with its own device; the second side published there.
  const asked = older.requests.map(
    (each) =>
      `${each.method} ${each.path.replace(/^.*\//, '')}${each.device ? ` ${each.device}` : ''}`
  );
  const firstTry = asked.findIndex((each) => each.includes('get_token'));
  const fallback = asked.indexOf(`POST get ${callerDevice}`);
  assert.ok(firstTry >= 0, `no /get_token at the older service: ${asked}`);
  assert.ok(fallback > firstTry, `no /sfu/get after it: ${asked}`);
  assert.ok(
    asked.includes(`POST get ${calleeDevice}`),
    `the second side did not publish: ${asked}`
  );
  // At the current service: the second side's `/get_token` sufficed.
  const currentAsked = current.jwtRequests.map((each) => `${each.path} ${each.device}`);
  assert.ok(currentAsked.includes(`/get_token ${calleeDevice}`), `${currentAsked}`);
  assert.ok(!currentAsked.includes(`/sfu/get ${calleeDevice}`), `${currentAsked}`);
  results.services = { older: asked.length, current: currentAsked.length };

  // A token request of the frame that the service redirects elsewhere: the
  // service is reached, the redirect is refused, and the other origin
  // receives nothing. The same for a service address with a query, where
  // the path does not end in `/get_token` (Element Call appends it as text).
  const askRedirecting = (address) =>
    frameBody(one.page).evaluate(
      async (_body, [service, room]) => {
        const query = new URLSearchParams(window.location.search);
        try {
          const response = await fetch(service, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              room_id: room,
              slot_id: 'm.call#ROOM',
              openid_token: { access_token: 'redirect-check', token_type: 'Bearer' },
              member: {
                id: 'redirect-check',
                claimed_user_id: query.get('userId'),
                claimed_device_id: query.get('deviceId'),
              },
            }),
          });
          return `answered ${response.status}`;
        } catch (error) {
          return `failed ${error.name}`;
        }
      },
      [address, roomId]
    );
  const redirectingAt = `http://127.0.0.1:${portBase + 3}`;
  assert.equal(await askRedirecting(`${redirectingAt}/svc/get_token`), 'failed TypeError');
  assert.ok(redirected.includes('POST /svc/get_token'), `${redirected}`);
  assert.equal(await askRedirecting(`${redirectingAt}/svc?v=1/get_token`), 'failed TypeError');
  assert.ok(redirected.includes('POST /svc?v=1/get_token'), `${redirected}`);
  assert.deepEqual(elsewhere, [], 'the redirect reached the other origin');
  results.redirect = `refused after ${redirected.length} requests reached the redirecting service, nothing reached the other origin`;

  // Both hang up.
  for (const { page } of [one, two]) {
    // eslint-disable-next-line no-await-in-loop
    await frameBody(page)
      .locator('[data-testid="incall_leave"]')
      .click()
      .catch(() => undefined);
  }
};

const sessions = [];
try {
  try {
    await run(sessions);
  } catch (error) {
    await Promise.all(
      sessions.map(async (session, index) => {
        const text = await session.page.evaluate(() => document.body.innerText).catch(() => '');
        console.error(scrub(`PAGE ${index + 1}: ${text}`).slice(0, 1000));
        const trouble = session.lines.filter((line) => /^(error|warning)/.test(line));
        console.error(scrub(`TROUBLE ${index + 1}: ${trouble.slice(-30).join(' | ')}`));
      })
    );
    console.error(scrub(`ERRORS: ${JSON.stringify(errors)}`));
    servers.forEach((server, index) =>
      console.error(scrub(`SERVER ${index + 1} (last 40 lines):\n${server.tail()}`))
    );
    const failure = error instanceof Error ? error : new Error(String(error));
    console.error(scrub(failure.stack ?? failure.message));
    // What the run measured up to the failing step: the last result
    // recorded is the step before it.
    console.error(`REACHED:\n${report(scrub, results)}`);
    process.exitCode = 1;
  }
  if (!process.exitCode) console.log(report(scrub, results));
} finally {
  current.close();
  olderProxy.close();
  older.close();
  elsewhereServer.close();
  redirecting.close();
  await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  await Promise.all(servers.map((server) => server.remove()));
  process.exit(process.exitCode ?? 0);
}
