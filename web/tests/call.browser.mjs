// Calls between two accounts of the real app against a real homeserver, with
// real media: each account in a browser profile of its own, with the fake
// camera and microphone Chromium offers. One starts a call in a room, the
// other sees it and joins, both get the other's audio and video, and both
// hang up. Then a call in a direct chat rings the other, who declines it
// once and answers it once. It needs what the `app` suite needs, two accounts, and a LiveKit
// SFU with its JWT service.
//
// The JWT service comes from the homeserver (`/rtc/transports`), or from
// DIRAC_TEST_RTC_FOCUS, the address of a JWT service: a small proxy in front
// of the homeserver then answers `/rtc/transports` with it and passes
// everything else on. Without either, the suite checks that a call cannot be
// started and says why.
//
// With DIRAC_SERVER_BIN, each account uses a Dirac server of its own
// (backend/host-server, serving the build in DIRAC_SERVER_WEB) instead of the
// backend in the browser: Element Call still runs in the tab, while its
// widget driver and the call's keys are the server's.

import assert from 'node:assert/strict';
import { resolve as resolvePath } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import {
  allowCalls,
  device,
  eventually,
  keepLinkPreviewsOff,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { report, scrubber } from './support/scrub.mjs';
import { logOut } from './support/openSettings.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const proxyPort = Number(process.env.CALL_TEST_PROXY_PORT ?? 8301);
if (!homeserver || accounts.length < 2) {
  // Not a pass: a run that checked nothing must not read as one.
  console.error('call: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(1);
}

// What the suite prints names no homeserver, call transport, account, room
// or token, whichever servers it runs against.
const { scrub, learn } = scrubber(homeserver);
if (focus) learn(focus);

const PATIENCE = { timeout: 60_000 };
const MEMBER = 'org.matrix.msc3401.call.member';
const CALL_LOGS = 'logs-element-call';

// With DIRAC_TEST_RTC_FOCUS, the app signs in through a proxy that offers
// that JWT service as the homeserver's only call transport.
const proxy = focus
  ? await startRtcProxy({ homeserver, focus, port: proxyPort, frontJwt: true })
  : undefined;
const appHomeserver = proxy ? `http://127.0.0.1:${proxyPort}` : homeserver;

// A Dirac server for each account, on CALL_TEST_SERVER_PORT and the next.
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
/** Where the app of the account `index` (0 calls, 1 is called) is. */
const baseOf = (index) => servers[index]?.base ?? base;
const loginUrl = (index) => `${baseOf(index)}/#/login/${encodeURIComponent(appHomeserver)}/`;

// The engine (BACKEND_TEST_BROWSER: chromium, the default, firefox, webkit
// or a Chromium channel), with its own stand-ins for a camera and a
// microphone where it has them.
const engines = { chromium, firefox, webkit };
const engine = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const chromiumMedia = {
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
};
const media = {
  chromium: chromiumMedia,
  firefox: {
    firefoxUserPrefs: {
      'media.navigator.streams.fake': true,
      'media.navigator.permission.disabled': true,
      // The test's LiveKit announces 127.0.0.1, which Firefox leaves out of
      // its connection candidates unless told otherwise.
      'media.peerconnection.ice.loopback': true,
      'media.peerconnection.ice.obfuscate_host_addresses': false,
    },
  },
  webkit: {},
};
const browser = engines[engine]
  ? await engines[engine].launch({ headless: true, ...media[engine] })
  : await chromium.launch({ headless: true, channel: engine, ...chromiumMedia });

const errors = [];

/** A browser profile of its own for one account, signed in. */
const signIn = async (account, userId, index) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    // Only Chromium's contexts take these; the others allow through prefs.
    permissions: engines[engine] && engine !== 'chromium' ? [] : ['microphone', 'camera'],
  });
  if (engine === 'firefox') {
    // Its connections, for `loudnessByStatistics`.
    await context.addInitScript(() => {
      const own = /** @type {any} */ (window);
      const Connection = window.RTCPeerConnection;
      own.testConnections = [];
      window.RTCPeerConnection = class extends Connection {
        /** @param {RTCConfiguration} [given] */
        constructor(given) {
          super(given);
          own.testConnections.push(this);
        }
      };
    });
  }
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
  // A call the page starts can be held on its way to the backend, as a
  // click the app took late: `__holdCallStarts`, then `__releaseCallStarts()`.
  await context.addInitScript(() => {
    const held = [];
    const page = /** @type {any} */ (window);
    page.__holdCallStarts = false;
    // A Dirac server's socket carries each message as JSON text.
    const read = (message) => {
      if (typeof message !== 'string') return message;
      try {
        return JSON.parse(message);
      } catch {
        return undefined;
      }
    };
    const hold = (send) =>
      /** @this {any} */
      function holding(message, ...rest) {
        const up = read(message);
        if (page.__holdCallStarts && up?.t === 'sub' && up.stream === 'call') {
          held.push(() => send.call(this, message, ...rest));
          return undefined;
        }
        return send.call(this, message, ...rest);
      };
    MessagePort.prototype.postMessage = hold(MessagePort.prototype.postMessage);
    Worker.prototype.postMessage = hold(Worker.prototype.postMessage);
    WebSocket.prototype.send = hold(WebSocket.prototype.send);
    page.__releaseCallStarts = () => {
      page.__holdCallStarts = false;
      held.splice(0).forEach((send) => send());
    };
  });
  // Every tone the page's ringtone starts is counted: `__ringTones`.
  await context.addInitScript(() => {
    const page = /** @type {any} */ (window);
    const Context = page.AudioContext ?? page.webkitAudioContext;
    if (!Context) return;
    const create = Context.prototype.createOscillator;
    Context.prototype.createOscillator = function counted(...rest) {
      page.__ringTones = (page.__ringTones ?? 0) + 1;
      return create.apply(this, rest);
    };
  });
  const page = await context.newPage();
  // The question about link previews in an encrypted chat is answered as it
  // comes; it would cover the call's controls and notices.
  await keepLinkPreviewsOff(page);
  const lines = [];
  page.on('pageerror', (error) => errors.push(`${userId}: ${error.message}`));
  page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  if (servers[index]) await signInToServer(page, servers[index].base);
  await page.goto(loginUrl(index));
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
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

const loudnessByContext = (page) =>
  page
    .frameLocator('iframe[title="Call Embed"]')
    .locator('body')
    .evaluate(async () => {
      const streams = [...document.querySelectorAll('audio')]
        .map((audio) => audio.srcObject)
        .filter(
          (stream) =>
            stream instanceof MediaStream &&
            stream.getAudioTracks().some((track) => track.readyState === 'live')
        );
      if (streams.length === 0) return 0;
      const context = new AudioContext();
      await context.resume();
      const analysers = streams.map((stream) => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        context.createMediaStreamSource(/** @type {MediaStream} */ (stream)).connect(analyser);
        return analyser;
      });
      const samples = new Float32Array(2048);
      let loudest = 0;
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
      return loudest;
    })
    .catch(() => 0);

/** The same by what the connections say of the sound they received. */
const loudnessByStatistics = (page) =>
  page
    .frameLocator('iframe[title="Call Embed"]')
    .locator('body')
    .evaluate(async () => {
      const read = async () => {
        const own = /** @type {any} */ (window);
        /** @type {RTCPeerConnection[]} */
        const made = own.testConnections ?? [];
        const open = made.filter((one) => one.connectionState !== 'closed');
        const all = await Promise.all(open.map((one) => one.getStats()));
        return new Map(
          all.flatMap((stats, i) =>
            [.../** @type {any} */ (stats).values()]
              .filter(({ type, kind }) => type === 'inbound-rtp' && kind === 'audio')
              .map((one) => [`${i} ${one.id}`, one])
          )
        );
      };
      const before = await read();
      await new Promise((resolve) => {
        setTimeout(resolve, 2000);
      });
      const after = await read();
      const levels = [...after]
        .filter(([id]) => before.has(id))
        .map(([id, one]) => {
          const was = before.get(id);
          const time = one.totalSamplesDuration - was.totalSamplesDuration;
          return time > 0.5 ? Math.sqrt((one.totalAudioEnergy - was.totalAudioEnergy) / time) : 0;
        });
      return Math.max(0, ...levels);
    })
    .catch(() => 0);

/**
 * How loud the loudest of the other people Element Call plays is, over two
 * seconds: a live track can be silent, and an encrypted one that could not be
 * decrypted is. Listening to the track itself stands still in a Firefox
 * without a window.
 */
const loudness = (page) =>
  engine === 'firefox' ? loudnessByStatistics(page) : loudnessByContext(page);

/** Whether each one hears the other. */
const hearEachOther = (pages) =>
  eventually(async () => (await Promise.all(pages.map(loudness))).every((level) => level > 0.005), {
    timeout: 30_000,
    every: 500,
  });

const results = {
  browser: engine,
  focus: focus ? 'test' : 'homeserver',
  backend: servers.length > 0 ? 'Dirac server' : 'browser',
};

const run = async (sessions) => {
  const caller = await device(homeserver, accounts[0]);
  const callee = await device(homeserver, accounts[1]);
  (await caller.callTransports()).forEach((transport) =>
    learn(transport.livekit_service_url ?? transport.url)
  );

  const roomId = await caller.createRoom({
    name: 'Call corner',
    preset: 'private_chat',
    invite: [callee.userId],
  });
  // As Dirac makes rooms: every member may join a call.
  await allowCalls(caller, roomId);
  await callee.join(roomId);
  // A voice room: opening it shows its call.
  const voiceId = await caller.createRoom({
    name: 'Voice corner',
    preset: 'private_chat',
    invite: [callee.userId],
    creation_content: { type: 'org.matrix.msc3417.call' },
  });
  await allowCalls(caller, voiceId);
  await callee.join(voiceId);
  await caller.send(roomId, 'ready when you are');

  // The call memberships someone holds in the room (an empty one is a leave),
  // leaving out the one of another device of theirs that a step below writes.
  const OTHER_DEVICE = 'OTHERDEVICE';
  const memberships = async (who) => {
    const state = await caller.get(`/rooms/${encodeURIComponent(roomId)}/state`);
    return state.filter(
      (each) =>
        each.type === MEMBER &&
        (each.state_key === who.userId || each.state_key.startsWith(`_${who.userId}_`)) &&
        Object.keys(each.content ?? {}).length > 0
    );
  };
  const membership = async (who) =>
    (await memberships(who)).filter((each) => !each.state_key.includes(OTHER_DEVICE));

  // An encrypted one, whose call is left and joined again.
  const rejoinId = await caller.createRoom({
    name: 'Revolving door',
    preset: 'private_chat',
    invite: [callee.userId],
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  await allowCalls(caller, rejoinId);
  await callee.join(rejoinId);

  // A direct chat, for the ringing below. Both are in it before they sign
  // in: Continuwuity does not tell a running client about a join made
  // elsewhere, so the app would keep it as an invite.
  // Encrypted, as the app makes direct chats: the call's media keys then go
  // to each device in to-device messages.
  const dmId = await caller.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [callee.userId],
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  await callee.join(dmId);
  // A direct chat as other clients make it, where a member's level does not
  // let it join calls: the invitee is no creator, and calls need the level
  // of other state.
  const lowDmId = await caller.createRoom({
    preset: 'private_chat',
    is_direct: true,
    invite: [callee.userId],
  });
  await callee.join(lowDmId);
  // A third, for the late answers: a caller rings a room three times in ten
  // minutes at most.
  const staleDmId = await caller.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [callee.userId],
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  await callee.join(staleDmId);
  await caller.setAccountData('m.direct', { [callee.userId]: [dmId, lowDmId, staleDmId] });
  await callee.setAccountData('m.direct', { [caller.userId]: [dmId, lowDmId, staleDmId] });
  await caller.send(lowDmId, 'no calls for you');
  await caller.send(dmId, 'calling you');
  await caller.send(staleDmId, 'calling you again');

  const [one, two] = await Promise.all([
    signIn(accounts[0], caller.userId, 0),
    signIn(accounts[1], callee.userId, 1),
  ]);
  sessions.push(one, two);

  // A room made in the app lets every member join calls, and keeps every
  // other power level the homeserver gives a room (the admins' hold on the
  // power levels, history visibility, encryption, ACLs and upgrades).
  await one.page.evaluate(() => {
    window.location.hash = '#/home/create/';
  });
  await one.page.getByLabel('Name', { exact: true }).fill('Made here');
  await one.page.getByRole('button', { name: 'Create room', exact: true }).click();
  const made = await eventually(
    async () =>
      /!([^/]+)/.exec(decodeURIComponent(await one.page.evaluate(() => window.location.hash)))?.[0],
    PATIENCE
  );
  const stateOf = (id, type) => caller.get(`/rooms/${encodeURIComponent(id)}/state/${type}/`);
  const reference = await caller.createRoom({
    name: 'Made elsewhere',
    room_version: (await stateOf(made, 'm.room.create')).room_version,
  });
  const [levels, expected] = await Promise.all([
    stateOf(made, 'm.room.power_levels'),
    stateOf(reference, 'm.room.power_levels'),
  ]);
  assert.deepEqual(levels, {
    ...expected,
    events: { ...expected.events, [MEMBER]: expected.users_default ?? 0 },
  });
  results.powerLevels = 'as the homeserver gives, members join calls';

  // The new room is encrypted, which brings the question about link previews.
  await waitForLinkPreviewsOff(one.page, PATIENCE);
  const desktopViewport = one.page.viewportSize();
  await one.page.setViewportSize({ width: 390, height: 844 });
  await one.page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, voiceId);
  await one.page.getByRole('button', { name: 'Chat', exact: true }).click(PATIENCE);
  const callChatTitle = one.page.locator('header [aria-live="polite"][aria-atomic="true"]');
  await callChatTitle.getByText('Voice corner', { exact: true }).waitFor(PATIENCE);
  assert.equal(await callChatTitle.count(), 1);
  await one.page.getByRole('button', { name: 'Close chat', exact: true }).click(PATIENCE);
  await one.page.setViewportSize(desktopViewport);
  results.phoneChatTitle = 'room name in one atomic polite live region';

  const openRoom = async ({ page }) => {
    await page.locator(`[data-room-id="${roomId}"]`).getByText('Call corner').click(PATIENCE);
    await page.getByTestId('timeline').getByText('ready when you are').waitFor(PATIENCE);
  };
  await openRoom(one);
  await openRoom(two);

  const callButton = (page) => page.getByTestId('room-call');
  // How many are in the call: on the call bar of one in it, and on the
  // room's row in the room list.
  const callBar = (page, count) =>
    page.getByRole('button', { name: 'Live' }).filter({ hasText: `${count} Live` });
  // (A row under the pointer shows the count alone.)
  const roomRow = (page, count) =>
    page.locator(`[data-room-id="${roomId}"]`).getByText(new RegExp(`^${count}( Live)?$`));

  // Without a call transport the button says why it cannot call.
  if ((await callButton(one.page).isDisabled()) && !focus) {
    await callButton(one.page).hover();
    await one.page
      .getByText(
        'Your homeserver doesn’t support starting calls. You can still join calls others start.'
      )
      .waitFor(PATIENCE);
    results.call = 'no transport';
    return;
  }

  // The first account starts the call. Through the test's JWT service, the
  // service turns down the first two token requests, as a flaky one does:
  // the start is tried again with a new Element Call, and connects once the
  // homeserver took its call membership.
  proxy?.refuseTokens(2);
  await callButton(one.page).click(PATIENCE);
  await one.page.locator('iframe[title="Call Embed"]').waitFor({ state: 'attached', ...PATIENCE });
  if (proxy) {
    await one.page.getByText('Couldn’t connect. Retrying…').first().waitFor(PATIENCE);
  }
  await eventually(async () => (await membership(caller)).length === 1, PATIENCE);
  if (proxy) {
    assert.equal(proxy.refusalsLeft(), 0);
    results.retry = 'two token requests refused, connected on a retry';
  }
  // The call bar shows the room and the one person in it.
  await callBar(one.page, 1).waitFor(PATIENCE);

  // A ring in a room that is not a direct chat with its sender does not
  // ring, though it names the sender's membership in the room's call as a
  // ring must: it is the room that keeps it from ringing. A message sent
  // after it shows the callee's app has read past it; the app decides
  // whether a ring can ring as it reads it.
  const [callerMembership] = await membership(caller);
  assert.ok(callerMembership?.event_id, "the caller's membership has an event ID");
  await caller.put(
    `/rooms/${encodeURIComponent(
      roomId
    )}/send/org.matrix.msc4075.rtc.notification/ring-${Date.now()}`,
    {
      notification_type: 'ring',
      sender_ts: Date.now(),
      lifetime: 30_000,
      'm.mentions': { user_ids: [callee.userId], room: false },
      'm.relates_to': { rel_type: 'm.reference', event_id: callerMembership.event_id },
    }
  );
  await caller.send(roomId, 'after the ring');
  await two.page.getByTestId('timeline').getByText('after the ring').waitFor(PATIENCE);
  assert.equal(
    await two.page.getByTestId('incoming-calls').count(),
    0,
    'a room that is not a direct chat rang'
  );
  results.groupRing = 'not rung, with a real reference';

  // The second account sees the call going on in the room, and joins it.
  await roomRow(two.page, 1).waitFor(PATIENCE);
  await eventually(
    async () => (await callButton(two.page).getAttribute('aria-label')) === 'Join Call',
    PATIENCE
  );
  await callButton(two.page).click();
  await eventually(async () => (await membership(callee)).length === 1, PATIENCE);
  await callBar(one.page, 2).waitFor(PATIENCE);
  await callBar(two.page, 2).waitFor(PATIENCE);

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
  await hearEachOther([one.page, two.page]);
  results.media = { ...both, audible: true };

  // What the app's own call controls (CallControl.ts) find in Element
  // Call's page: its leave, settings, screen share and layout buttons, and
  // the reactions toggle, which has no test ID and is found by walking back
  // from the leave button.
  const controls = await one.page
    .frameLocator('iframe[title="Call Embed"]')
    .locator('body')
    .evaluate(() => {
      const leave = document.querySelector('[data-testid="incall_leave"]');
      let reactions = leave?.previousElementSibling;
      while (reactions && !reactions.hasAttribute('data-testid')) {
        if (reactions.hasAttribute('aria-haspopup')) break;
        reactions = reactions.previousElementSibling;
      }
      return {
        leave: !!leave,
        reactions: !!reactions?.hasAttribute('aria-haspopup'),
        settings: !!(
          document.querySelector('[data-testid="settings-bottom-left"]') ??
          document.querySelector('[data-testid="settings-bottom-center"]')
        ),
        screenshare: !!document.querySelector('[data-testid="incall_screenshare"]'),
        spotlight: !!document.querySelector('input[value="spotlight"]'),
        grid: !!document.querySelector('input[value="grid"]'),
      };
    });
  assert.deepEqual(
    controls,
    {
      leave: true,
      reactions: true,
      settings: true,
      screenshare: true,
      spotlight: true,
      grid: true,
    },
    'every control the call bar drives is found'
  );
  results.controls = Object.keys(controls).length;

  // The chat opens beside the call, below it or in its place, by the window's
  // size, and the call goes on in the same frame: it is not joined again.
  const wide = one.page.viewportSize();
  const frame = one.page.locator('iframe[title="Call Embed"]');
  const inFrame = one.page.frameLocator('iframe[title="Call Embed"]').locator('body');
  await inFrame.evaluate(() => Reflect.set(window, 'sameCall', true));
  const joinedAs = (await membership(caller))[0]?.event_id;
  const chatPlaces = {};
  for (const [name, width, height] of [
    ['wide', 1376, 1032],
    ['upright', 1032, 1376],
    ['half', 683, 1032],
    ['foldable', 674, 841],
    ['phone', 390, 844],
  ]) {
    await one.page.setViewportSize({ width, height });
    await one.page.getByRole('button', { name: 'Open Chat', exact: true }).first().click(PATIENCE);
    const close = one.page.getByRole('button', { name: 'Close chat', exact: true });
    await close.waitFor(PATIENCE);
    const place = async () => {
      if (!(await frame.isVisible())) return 'instead';
      const call = await frame.boundingBox();
      const chat = await one.page.getByTestId('room-composer').boundingBox();
      return call.x + call.width <= chat.x ? 'beside' : 'below';
    };
    const expected = { wide: 'beside', phone: 'instead' }[name] ?? 'below';
    await eventually(async () => (await place()) === expected, PATIENCE);
    if (expected !== 'instead') {
      await eventually(async () => (await callMedia(one.page)).playingVideos >= 2, PATIENCE);
    }
    if (process.env.CALL_TEST_SCREENSHOTS) {
      await one.page.screenshot({ path: `${process.env.CALL_TEST_SCREENSHOTS}/chat-${name}.png` });
    }
    await close.click();
    await frame.waitFor({ state: 'visible', ...PATIENCE });
    chatPlaces[name] = expected;
  }
  await one.page.setViewportSize(wide);
  assert.equal(await inFrame.evaluate(() => Reflect.get(window, 'sameCall')), true, 'the frame');
  assert.equal((await membership(caller))[0]?.event_id, joinedAs, 'the membership');
  await hearEachOther([one.page, two.page]);
  results.chatPlaces = chatPlaces;

  // The call is drawn over the room's own background in either theme: the
  // frame paints none of its own (an opaque white canvas behind Element
  // Call's dark theme once the app's root declared the dark color scheme).
  const frameCorner = async (page) => {
    const box = await page.locator('iframe[title="Call Embed"]').boundingBox();
    assert.ok(box, 'the call frame is on screen');
    const shot = await page.screenshot({
      clip: { x: box.x + 4, y: box.y + 4, width: 4, height: 4 },
    });
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 4;
      canvas.height = 4;
      const context = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
      context.drawImage(image, 0, 0);
      return [...context.getImageData(1, 1, 1, 1).data.slice(0, 3)];
    }, shot.toString('base64'));
  };
  /** The frame's corner once the app is in `scheme`, checked against it. */
  const cornerIn = async (scheme) => {
    await one.page.emulateMedia({ colorScheme: scheme });
    await eventually(
      () =>
        one.page
          .frameLocator('iframe[title="Call Embed"]')
          .locator('body')
          .evaluate((body, theme) => body.classList.contains(`cpd-theme-${theme}`), scheme),
      PATIENCE
    );
    const corner = await eventually(async () => {
      const rgb = await frameCorner(one.page);
      return (scheme === 'dark' ? Math.max(...rgb) < 96 : Math.min(...rgb) > 192) ? rgb : undefined;
    }, PATIENCE).catch(async () => {
      throw new Error(`the call frame shows ${await frameCorner(one.page)} in the ${scheme} theme`);
    });
    return corner.join(',');
  };
  results.frameBackground = { dark: await cornerIn('dark'), light: await cornerIn('light') };

  // Element Call keeps what its logger writes, tokens included, in a store of
  // the app's origin (its frame is the app's): there during the call, gone
  // once the call is.
  const stores = (page) =>
    page.evaluate(async () => (await indexedDB.databases()).map((store) => store.name));
  await eventually(async () => (await stores(one.page)).includes(CALL_LOGS), PATIENCE);

  // The first account hangs up from the call bar; the second stays.
  await one.page.getByRole('button', { name: 'End', exact: true }).first().click();
  await eventually(async () => (await membership(caller)).length === 0, PATIENCE);
  await one.page
    .locator('iframe[title="Call Embed"]')
    .waitFor({ state: 'detached', timeout: 30_000 });
  await eventually(async () => !(await stores(one.page)).includes(CALL_LOGS), PATIENCE);
  results.callLogs = 'removed after the call';
  await callBar(two.page, 1).waitFor(PATIENCE);
  await roomRow(one.page, 1).waitFor(PATIENCE);
  // The room is back to its chat for the one who left, with the call still
  // going on there.
  await one.page.getByTestId('timeline').waitFor(PATIENCE);
  await eventually(
    async () => (await callButton(one.page).getAttribute('aria-label')) === 'Join Call',
    PATIENCE
  );

  // Another device of the second account is in the call too (written here
  // for it), and the second one's Element Call asks to write that device's
  // membership, which the app refuses: what the app leaves for this device
  // never comes from what a widget asked for.
  const otherKey = `_${callee.userId}_${OTHER_DEVICE}_m.call`;
  const putOther = (room, content) =>
    callee.put(
      `/rooms/${encodeURIComponent(room)}/state/${MEMBER}/${encodeURIComponent(otherKey)}`,
      content
    );
  const otherMembership = {
    application: 'm.call',
    call_id: '',
    scope: 'm.room',
    device_id: OTHER_DEVICE,
    focus_active: { type: 'livekit', focus_selection: 'oldest_membership' },
    foci_preferred: [],
    // As Element Call writes it: a membership says how long it lasts.
    expires: 4 * 3600 * 1000,
  };
  await putOther(roomId, otherMembership);
  await two.page
    .frameLocator('iframe[title="Call Embed"]')
    .locator('body')
    .evaluate(
      (element, [type, key, device]) =>
        window.parent.postMessage(
          {
            api: 'fromWidget',
            widgetId: 'call-embed',
            requestId: 'test-other-device',
            action: 'send_event',
            data: { type, state_key: key, content: { application: 'm.call', device_id: device } },
          },
          window.location.origin
        ),
      [MEMBER, otherKey, OTHER_DEVICE]
    );
  // The second account is in the call on two devices: the call bar counts
  // each device; the room list counts people. (The cards are checked in the
  // voice room below, whose call view a tab not in the call shows.)
  await callBar(two.page, 2).waitFor(PATIENCE);
  await roomRow(one.page, 1).waitFor(PATIENCE);
  results.twoDevices = { bar: 2, people: 1 };

  // The second one's tab closes in the call while another tab of the same
  // browser keeps the app: the call is left for it at once, whether the
  // homeserver has delayed leaves (Continuwuity has none) or not.
  const spare = await two.context.newPage();
  await keepLinkPreviewsOff(spare);
  spare.on('pageerror', (error) => errors.push(`${callee.userId}: ${error.message}`));
  spare.on('console', (message) => two.lines.push(`${message.type()}: ${message.text()}`));
  await spare.goto(`${baseOf(1)}/#/home/`);
  await spare.locator(`[data-room-id="${roomId}"]`).waitFor(PATIENCE);
  const closed = Date.now();
  await two.page.close();
  await eventually(async () => (await membership(callee)).length === 0, { timeout: 15_000 });
  results.closedTab = `left in ${((Date.now() - closed) / 1000).toFixed(1)} s`;
  two.page = spare;
  // The other device is still in the call; it leaves.
  assert.equal((await memberships(callee)).length, 1, "the other device's membership stays");
  await putOther(roomId, {});
  results.otherDevice = 'kept';
  // And the call is over.
  await eventually(
    async () => (await callButton(one.page).getAttribute('aria-label')) === 'Start Call',
    PATIENCE
  );
  results.call = 'start, join, media, leave';

  // In a voice room's call in one tab, the account's other tab of the same
  // browser offers no second join: neither the room's Join button nor its
  // row, clicked again, which the backend would refuse.
  const voiceRow = (page) => page.locator(`[data-room-id="${voiceId}"]`);
  await voiceRow(two.page).click(PATIENCE);
  const voiceJoin = (page) => page.getByRole('button', { name: 'Join', exact: true });
  await voiceJoin(two.page).click(PATIENCE);
  const voiceMembership = async () => {
    const state = await callee.get(`/rooms/${encodeURIComponent(voiceId)}/state`);
    return state.filter(
      (each) =>
        each.type === MEMBER &&
        (each.state_key === callee.userId || each.state_key.startsWith(`_${callee.userId}_`)) &&
        Object.keys(each.content ?? {}).length > 0
    );
  };
  await eventually(async () => (await voiceMembership()).length === 1, PATIENCE);
  const twin = await two.context.newPage();
  await keepLinkPreviewsOff(twin);
  // Every time the other tab loads Element Call is a launch.
  let launches = 0;
  twin.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/element-call/index.html')) launches += 1;
  });
  twin.on('pageerror', (error) => errors.push(`${callee.userId}: ${error.message}`));
  twin.on('console', (message) => two.lines.push(`${message.type()}: ${message.text()}`));
  await twin.goto(`${baseOf(1)}/#/home/`);
  await voiceRow(twin).click(PATIENCE);
  await twin.getByText('End the call in your other window before joining here.').waitFor(PATIENCE);
  assert.ok(await voiceJoin(twin).isDisabled(), 'Join is offered in the other tab');
  // Another device of the account joins this call too: the call view of the
  // tab not in it shows a card for each device.
  await putOther(voiceId, otherMembership);
  const cards = twin.locator(`[data-call-member="${callee.userId}"]`);
  await eventually(async () => (await cards.count()) === 2, PATIENCE);
  results.twoDevices.cards = await cards.count();
  await putOther(voiceId, {});
  await eventually(async () => (await cards.count()) === 1, PATIENCE);
  await voiceRow(twin).click();
  // The click is handled and drawn by the next frame.
  await twin.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      })
  );
  await twin.getByText('End the call in your other window before joining here.').waitFor(PATIENCE);
  assert.equal(launches, 0, 'the other tab launched Element Call');
  assert.equal(await twin.locator('iframe[title="Call Embed"]').count(), 0);
  assert.equal(await twin.getByText(/already in a call|Call failed/i).count(), 0);
  await twin.close();
  await two.page.getByRole('button', { name: 'End', exact: true }).first().click();
  await eventually(async () => (await voiceMembership()).length === 0, PATIENCE);
  results.otherWindow = { launches };

  // The second account's last tab closes in a call: nothing of the app is
  // left to leave it then, so the app leaves it when it starts again. (Where
  // the homeserver has delayed leaves, the homeserver may have done so
  // first.)
  await openRoom(two);
  await callButton(two.page).click(PATIENCE);
  await eventually(async () => (await membership(callee)).length === 1, PATIENCE);
  await two.page.close();
  const stillIn = (await membership(callee)).length === 1;
  const again = await two.context.newPage();
  await keepLinkPreviewsOff(again);
  again.on('pageerror', (error) => errors.push(`${callee.userId}: ${error.message}`));
  again.on('console', (message) => two.lines.push(`${message.type()}: ${message.text()}`));
  const reopened = Date.now();
  await again.goto(`${baseOf(1)}/#/home/`);
  await eventually(async () => (await membership(callee)).length === 0, PATIENCE);
  results.lastTab = stillIn
    ? `left ${((Date.now() - reopened) / 1000).toFixed(1)} s after the app started again`
    : 'left as the tab closed';
  two.page = again;
  await two.page.locator(`[data-room-id="${roomId}"]`).waitFor(PATIENCE);

  // A call in a direct chat rings the other account: once it declines, and
  // once it answers.
  const dmMembership = async (who, room = dmId) => {
    const state = await caller.get(`/rooms/${encodeURIComponent(room)}/state`);
    return state.filter(
      (each) =>
        each.type === MEMBER &&
        (each.state_key === who.userId || each.state_key.startsWith(`_${who.userId}_`)) &&
        Object.keys(each.content ?? {}).length > 0
    );
  };
  // Direct chats are not in the home list: open it by its address.
  await one.page.evaluate((id) => {
    window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
  }, dmId);
  await one.page.getByTestId('timeline').getByText('calling you').waitFor(PATIENCE);
  // The callee looks at another room meanwhile.
  const ring = two.page.getByTestId('incoming-calls');

  // The ring shows; if it does not, what the room holds says whether it was sent.
  const rung = async () => {
    try {
      await ring.waitFor(PATIENCE);
    } catch (error) {
      const events = await caller.latest(dmId, 20);
      const seen = events.map((event) => `${event.type} ${event.sender}`);
      // Whether the callee knows of the call once it opens the chat, and
      // whether the ring shows then.
      await two.page.evaluate((id) => {
        window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
      }, dmId);
      const button = await callButton(two.page)
        .getAttribute('aria-label', { timeout: 20_000 })
        .catch(() => 'none');
      const later = await ring
        .waitFor({ timeout: 15_000 })
        .then(() => 'shown')
        .catch(() => 'not shown');
      console.error(scrub(`after opening the chat: button ${button}, ring ${later}`));
      throw new Error(`no ring shown; the room's latest events: ${JSON.stringify(seen)}`, {
        cause: error,
      });
    }
  };

  const hangUp = async (who, page, room = dmId) => {
    const end = page.getByRole('button', { name: 'End', exact: true }).first();
    if (await end.isVisible()) await end.click();
    await eventually(async () => (await dmMembership(who, room)).length === 0, PATIENCE);
  };

  // While the callee's level does not let it join the chat's calls, the ring
  // offers no way to answer, and says why; once it does, it does.
  await one.page.evaluate((id) => {
    window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
  }, lowDmId);
  await one.page.getByTestId('timeline').getByText('no calls for you').waitFor(PATIENCE);
  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller, lowDmId)).length === 1, PATIENCE);
  await rung();
  await ring.getByText("You don't have permission to join calls here.").waitFor(PATIENCE);
  assert.ok(await ring.getByRole('button', { name: 'Voice' }).isDisabled());
  assert.ok(await ring.getByRole('button', { name: 'Video' }).isDisabled());
  const levelsPath = `/rooms/${encodeURIComponent(lowDmId)}/state/m.room.power_levels/`;
  const lowLevels = await caller.get(levelsPath);
  await caller.put(levelsPath, { ...lowLevels, events: { ...lowLevels.events, [MEMBER]: 0 } });
  await eventually(async () => ring.getByRole('button', { name: 'Voice' }).isEnabled(), PATIENCE);
  results.ringPermission = 'no answer without the level';
  await pressSettled(ring.getByRole('button', { name: 'Decline' }));
  await ring.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await dmMembership(caller, lowDmId)).length === 0, PATIENCE);
  const endLow = one.page.getByRole('button', { name: 'End', exact: true }).first();
  if (await endLow.isVisible()) await endLow.click();

  // The caller hangs up while it rings: the ring goes once the callee's app
  // sees the caller's call is over, without anyone answering or declining.
  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller, lowDmId)).length === 1, PATIENCE);
  await rung();
  await one.page.getByRole('button', { name: 'End', exact: true }).first().click();
  await eventually(async () => (await dmMembership(caller, lowDmId)).length === 0, PATIENCE);
  const hungUp = Date.now();
  await ring.waitFor({ state: 'detached', timeout: 30_000 });
  results.callerHangsUp = `ring gone ${((Date.now() - hungUp) / 1000).toFixed(1)} s after`;
  await one.page.evaluate((id) => {
    window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
  }, dmId);
  await one.page.getByTestId('timeline').getByText('calling you').waitFor(PATIENCE);

  // One ringtone per ring: a tab opened while it rings, and the ringing tab
  // loaded again over the running backend, show the ring and sound nothing,
  // also once the first tab's claim on the ring is seconds old.
  const tones = (page) => page.evaluate(() => /** @type {any} */ (window).__ringTones ?? 0);
  const wait = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller)).length === 1, PATIENCE);
  await rung();
  await eventually(async () => (await tones(two.page)) > 0, PATIENCE);
  await wait(5_500);
  const ringUrl = two.page.url();
  const third = await two.context.newPage();
  await third.goto(ringUrl);
  await third.getByTestId('incoming-calls').waitFor(PATIENCE);
  await wait(1_500);
  assert.equal(await tones(third), 0, 'a second tab sounded the ring again');
  // Loaded again while the other tab keeps the backend running.
  await two.page.reload();
  await ring.waitFor(PATIENCE);
  await wait(1_500);
  assert.equal(await tones(two.page), 0, 'the ringing tab loaded again sounded the ring again');
  await third.close();
  results.ringOnce = 'one ringtone across tabs and a reload';
  await hangUp(caller, one.page);
  await ring.waitFor({ state: 'detached', ...PATIENCE });

  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller)).length === 1, PATIENCE);
  await rung();
  await pressSettled(ring.getByRole('button', { name: 'Decline' }));
  await ring.waitFor({ state: 'detached', ...PATIENCE });
  // The decline is encrypted in the chat; the caller's Element Call reads it
  // and ends the call it started.
  await eventually(async () => (await dmMembership(caller)).length === 0, PATIENCE);
  await hangUp(caller, one.page);

  // An Answer that reaches the backend once the call it answers is over:
  // the callee joins nothing, and the chat says the call ended, also once
  // the call's frame is gone. First the caller hangs up; then the caller
  // hangs up and calls again, and the new ring can still be answered.
  await one.page.evaluate((id) => {
    window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
  }, staleDmId);
  await one.page.getByTestId('timeline').getByText('calling you again').waitFor(PATIENCE);
  const pause = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  const calleeIn = async () => (await dmMembership(callee, staleDmId)).length > 0;
  const staleAnswer = async (meanwhile) => {
    await rung();
    await two.page.evaluate(() => {
      /** @type {any} */ (window).__holdCallStarts = true;
    });
    await pressSettled(ring.getByRole('button', { name: 'Voice' }));
    await meanwhile();
    // Time for the callee's backend to see it (the homeserver is local).
    await pause(4_000);
    await two.page.evaluate(() => /** @type {any} */ (window).__releaseCallStarts());
    const notice = two.page.getByTestId('call-ended-notice');
    await notice.waitFor(PATIENCE);
    await two.page
      .locator('iframe[title="Call Embed"]')
      .waitFor({ state: 'detached', ...PATIENCE });
    await pause(3_000);
    assert.ok(await notice.isVisible(), 'the notice outlives the call frame');
    assert.equal(await calleeIn(), false, 'the refused answer wrote no membership');
  };
  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller, staleDmId)).length === 1, PATIENCE);
  await staleAnswer(async () => {
    await one.page.getByRole('button', { name: 'End', exact: true }).first().click();
    await eventually(async () => (await dmMembership(caller, staleDmId)).length === 0, PATIENCE);
  });
  await two.page.getByTestId('call-ended-notice').getByRole('button', { name: 'Dismiss' }).click();
  await one.page.getByTestId('room-call').waitFor(PATIENCE);
  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller, staleDmId)).length === 1, PATIENCE);
  const first = (await dmMembership(caller, staleDmId))[0].event_id;
  await staleAnswer(async () => {
    await one.page.getByRole('button', { name: 'End', exact: true }).first().click();
    await eventually(async () => (await dmMembership(caller, staleDmId)).length === 0, PATIENCE);
    await callButton(one.page).click(PATIENCE);
    await eventually(async () => {
      const now = await dmMembership(caller, staleDmId);
      return now.length === 1 && now[0].event_id !== first;
    }, PATIENCE);
  });
  results.staleAnswer = 'refused after a hang up and after a new ring; notice kept';
  // The new ring is still there to answer.
  await pressSettled(ring.getByRole('button', { name: 'Voice' }));
  await eventually(async () => (await dmMembership(callee, staleDmId)).length === 1, PATIENCE);
  await ring.waitFor({ state: 'detached', ...PATIENCE });
  await callBar(one.page, 2).waitFor(PATIENCE);
  // Each hears the other through the call's encryption.
  await hearEachOther([one.page, two.page]);
  await hangUp(caller, one.page, staleDmId);
  await hangUp(callee, two.page, staleDmId);
  results.ring = 'decline, answer (encrypted, heard both ways)';

  // Whoever leaves a call in an encrypted room and joins it again hears the
  // others and is heard and seen by them, each time: with the keys made since,
  // as nobody has those from before.
  const comeIn = async (who, page) => {
    await callButton(page).click(PATIENCE);
    await eventually(async () => (await dmMembership(who, rejoinId)).length === 1, PATIENCE);
  };
  const bothThere = async () => {
    await callBar(one.page, 2).waitFor(PATIENCE);
    await callBar(two.page, 2).waitFor(PATIENCE);
    await hearEachOther([one.page, two.page]);
    await eventually(
      async () =>
        (
          await Promise.all([one.page, two.page].map(callMedia))
        ).every(({ playingVideos }) => playingVideos >= 2),
      PATIENCE
    );
  };
  await Promise.all(
    [one.page, two.page].map((page) =>
      page.evaluate((id) => {
        window.location.hash = `#/home/${encodeURIComponent(id)}/`;
      }, rejoinId)
    )
  );
  await comeIn(caller, one.page);
  await comeIn(callee, two.page);
  await bothThere();
  const turns = [
    [callee, two.page],
    [callee, two.page],
    [caller, one.page],
    [callee, two.page],
  ];
  for (const [who, page] of turns) {
    await hangUp(who, page, rejoinId);
    await page
      .locator('iframe[title="Call Embed"]')
      .waitFor({ state: 'detached', timeout: 30_000 });
    await comeIn(who, page);
    await bothThere();
  }
  await hangUp(caller, one.page, rejoinId);
  await hangUp(callee, two.page, rejoinId);
  results.rejoin = `${turns.length} times, encrypted, heard and seen both ways each time`;
  await one.page.evaluate((id) => {
    window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
  }, dmId);
  await one.page
    .getByTestId('timeline')
    .getByText('calling you', { exact: true })
    .waitFor(PATIENCE);

  // The first account logs out in a call: the call is left before the
  // session ends, since the session cannot leave it afterwards.
  await callButton(one.page).click(PATIENCE);
  await eventually(async () => (await dmMembership(caller)).length === 1, PATIENCE);
  const loggingOut = Date.now();
  await logOut(one.page);
  await one.page.waitForURL(/#\/login\//, PATIENCE);
  // Well before a delayed leave, on a homeserver that has them.
  await eventually(async () => (await dmMembership(caller)).length === 0, { timeout: 8_000 });
  results.logout = `left in ${((Date.now() - loggingOut) / 1000).toFixed(1)} s`;

  // Signed in again in the same tab, the account is in no call: the one it
  // left went with the session, embed and all.
  await one.page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await one.page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await one.page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await one.page.waitForURL((url) => !url.hash.startsWith('#/login'), PATIENCE);
  await one.page.getByText('Call corner').first().waitFor(PATIENCE);
  assert.equal(await one.page.locator('iframe[title="Call Embed"]').count(), 0);
  assert.equal(await one.page.getByRole('button', { name: 'End', exact: true }).count(), 0);
  assert.equal((await dmMembership(caller)).length, 0);
  results.signedInAgain = 'no call left over';

  // The token requests turned down on purpose are the only errors.
  assert.deepEqual(
    errors.filter((error) => !error.includes('refused by the test')),
    []
  );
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
        console.error(
          `${scrub(`PAGE ${index + 1} ${session.page.url()}: ${text}`).slice(0, 1300)}`
        );
        const trouble = session.lines.filter((line) => /^(error|warning)/.test(line));
        console.error(scrub(`TROUBLE ${index + 1}: ${trouble.slice(-30).join(' | ')}`));
        console.error(scrub(`CONSOLE ${index + 1}: ${session.lines.slice(-20).join(' | ')}`));
        if (process.env.CALL_TEST_SCREENSHOTS) {
          await session.page
            .screenshot({ path: `${process.env.CALL_TEST_SCREENSHOTS}/call-${index + 1}.png` })
            .catch(() => undefined);
        }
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
  // A run is over once its result is out: nothing left open (a request the
  // proxy still passes on, a browser slow to close) holds the process.
  proxy?.close();
  await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  await Promise.all(servers.map((server) => server.remove()));
  process.exit(process.exitCode ?? 0);
}
