// Whoever comes to a call is heard and seen by someone whose connection has
// used every slot it began with: four people were in the call, two left, and
// from then on one comes and goes. In Firefox the newcomer could stay silent
// or unseen for that one (`diracFirefoxSlots` in web/element-call/legacy-jwt.js).
//
//   node tests/call-slots.browser.mjs
//
// Then, for the same one: the freed slots show nobody, tell Element Call of
// nothing, and do not add up; a microphone and a camera off and on, a shared
// screen, a connection made again in place (with an ICE restart) and someone
// leaving meanwhile go as they should.
//
// Env: BACKEND_TEST_URL, DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (four),
//   DIRAC_TEST_RTC_FOCUS, CALL_TEST_PORT_BASE, as for `call-members`
//   CALL_TEST_BROWSER    chromium or firefox (default firefox)
//   CALL_SLOTS_JOINS     how many come after the first four (default 12)
//   CALL_TEST_NO_SCRIPT  1: without that part of the script, to see it fail

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, firefox } from 'playwright-core';
import {
  allowCalls,
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
} from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { report, scrubber } from './support/scrub.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const engine = process.env.CALL_TEST_BROWSER ?? 'firefox';
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const portBase = Number(process.env.CALL_TEST_PORT_BASE ?? 8703);
const joins = Number(process.env.CALL_SLOTS_JOINS ?? 12);
const withoutScript = process.env.CALL_TEST_NO_SCRIPT === '1';
if (!homeserver || accounts.length < 4 || !focus) {
  console.error(
    'call-slots: DIRAC_TEST_HOMESERVER, DIRAC_TEST_RTC_FOCUS and four DIRAC_TEST_ACCOUNTS are needed'
  );
  process.exit(1);
}
if (!['chromium', 'firefox'].includes(engine)) {
  console.error(`call-slots: no CALL_TEST_BROWSER ${engine} here`);
  process.exit(1);
}

const { scrub, learn } = scrubber(homeserver);
learn(focus);
const PATIENCE = { timeout: 60_000 };
const MEMBER = 'org.matrix.msc3401.call.member';
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const seconds = (ms) => Number((ms / 1000).toFixed(1));

const proxies = await Promise.all(
  accounts
    .slice(0, 4)
    .map((_, index) => startRtcProxy({ homeserver, focus, port: portBase + index }))
);
const browser =
  engine === 'firefox'
    ? await firefox.launch({
        headless: true,
        firefoxUserPrefs: {
          'media.navigator.streams.fake': true,
          'media.navigator.permission.disabled': true,
          'media.autoplay.default': 0,
          // The test's call server may be on this machine.
          'media.peerconnection.ice.loopback': true,
          'media.peerconnection.ice.obfuscate_host_addresses': false,
        },
      })
    : await chromium.launch({
        headless: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
      });
const results = {};
let step = 'signing in';

/**
 * In Element Call's frame, `__slots` keeps the newest connection's samples of
 * what comes in by its slot (`mid`), the tracks it was given with a stream,
 * and its offers' slots and ICE names. A shared screen is a drawn one: a
 * browser without a screen has none.
 */
const watchSlots = () => {
  const page = /** @type {any} */ (window);
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    let turn = 0;
    setInterval(() => {
      turn += 1;
      context.fillStyle = `hsl(${(turn * 40) % 360} 80% 50%)`;
      context.fillRect(0, 0, 640, 360);
    }, 100);
    return canvas.captureStream(10);
  };
  if (!window.location.pathname.includes('/element-call/')) return;
  const kept = { samples: [], given: [], offers: [], connections: 0 };
  page.__slots = kept;
  const Native = page.RTCPeerConnection;
  let newest;
  page.RTCPeerConnection = class extends Native {
    constructor(...given) {
      super(...given);
      newest = this;
      kept.connections += 1;
      this.addEventListener('track', ({ track, streams }) => {
        if (streams.length > 0) kept.given.push({ at: Date.now(), kind: track.kind });
      });
      this.addEventListener('signalingstatechange', () => {
        if (this.signalingState !== 'have-local-offer') return;
        const sdp = this.localDescription?.sdp ?? '';
        kept.offers.push({
          slots: sdp.split(/^(?=m=)/m).filter((each) => /^m=(audio|video)/.test(each)).length,
          ice: /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1],
        });
      });
    }
  };
  setInterval(async () => {
    const stats = await newest?.getStats().catch(() => undefined);
    if (!stats) return;
    const slots = {};
    stats.forEach((entry) => {
      if (entry.type !== 'inbound-rtp') return;
      slots[`${entry.kind} ${entry.mid}`] =
        entry.kind === 'audio' ? entry.totalAudioEnergy ?? 0 : entry.framesDecoded ?? 0;
    });
    kept.samples.push({ at: Date.now(), slots });
  }, 200);
};

const signIn = async (index, userId) => {
  const through = `http://127.0.0.1:${portBase + index}`;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(engine === 'chromium' ? { permissions: ['microphone', 'camera'] } : {}),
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
    const script = readFileSync(new URL('../element-call/legacy-jwt.js', import.meta.url), 'utf8');
    const start = script.indexOf('(function diracFirefoxSlots()');
    assert.ok(start > 0, 'the part to leave out');
    await context.route(
      (url) => url.pathname.endsWith('/element-call/legacy-jwt.js'),
      (route) => route.fulfill({ contentType: 'text/javascript', body: script.slice(0, start) })
    );
  }
  await context.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  await context.addInitScript(watchSlots);
  // The call's own socket to its media server, to drop it.
  const signal = { open: [], held: false };
  await context.routeWebSocket(/\/rtc(\/v\d+)?\/?(\?|$)/, async (socket) => {
    while (signal.held) await pause(100); // eslint-disable-line no-await-in-loop
    socket.connectToServer();
    signal.open.push(socket);
  });
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  const lines = [];
  page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${base}/#/login/${encodeURIComponent(through)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[index].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[index].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL((url) => !url.hash.startsWith('#/login'), PATIENCE);
  return { page, lines, index, signal };
};

const callFrame = (page) => page.frames().find((each) => each.url().includes('/element-call/'));
const kept = async ({ page }) =>
  callFrame(page)
    ?.evaluate(() => {
      const { samples, ...rest } = /** @type {any} */ (window).__slots;
      return { ...rest, samples: samples.slice(-12) };
    })
    .catch(() => undefined);
/** How many slots gave out a sound and a picture over the last second. */
const coming = async (session) => {
  const { samples = [] } = (await kept(session)) ?? {};
  const last = samples.at(-1);
  const before = samples.at(-6);
  if (!last || !before) return { sounds: 0, pictures: 0 };
  const grew = (kind, by) =>
    Object.entries(last.slots).filter(
      ([slot, value]) => slot.startsWith(kind) && value > (before.slots[slot] ?? 0) + by
    ).length;
  // The beep's energy, not the dither of a silent decoder.
  return { sounds: grew('audio', 1e-5), pictures: grew('video', 0) };
};
const comes = (session, sounds, pictures, timeout = 30_000) =>
  eventually(
    async () => {
      const now = await coming(session);
      return now.sounds === sounds && now.pictures === pictures;
    },
    { timeout, every: 200 }
  );
const tiles = async ({ page }) =>
  callFrame(page)?.evaluate(() => {
    const names = [...document.querySelectorAll('[data-testid="videoTile"]')];
    return names.filter((each) => each.checkVisibility()).length;
  });

const run = async (sessions) => {
  const people = await Promise.all(
    accounts.slice(0, 4).map((account) => device(homeserver, account))
  );
  const [ann, ben, cleo, dan] = people;
  const roomId = await ann.createRoom({
    name: 'Slots corner',
    preset: 'private_chat',
    invite: [ben, cleo, dan].map((each) => each.userId),
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  await allowCalls(ann, roomId);
  await Promise.all([ben, cleo, dan].map((each) => each.join(roomId)));
  sessions.push(
    ...(await Promise.all(people.map((person, index) => signIn(index, person.userId))))
  );
  const [one, two, three, four] = sessions;
  const callButton = ({ page }) => page.getByTestId('room-call');
  const press = (session, name) =>
    session.page.getByRole('button', { name, exact: true }).first().click(PATIENCE);
  const join = async (session) => {
    await eventually(
      async () => (await callButton(session).getAttribute('aria-label', PATIENCE)) === 'Join Call',
      { ...PATIENCE, every: 50 }
    );
    await callButton(session).click();
  };
  const leave = async (session, who) => {
    await press(session, 'End');
    await session.page
      .locator('iframe[title="Call Embed"]')
      .waitFor({ state: 'detached', ...PATIENCE });
    await eventually(
      async () =>
        (await ann.get(`/rooms/${encodeURIComponent(roomId)}/state`)).every(
          (each) =>
            each.type !== MEMBER ||
            !each.state_key.startsWith(`_${who.userId}_`) ||
            Object.keys(each.content ?? {}).length === 0
        ),
      PATIENCE
    );
  };
  /** Only `count` people are shown, for as long as someone could notice more. */
  const onlyShown = async (session, count) => {
    await eventually(async () => (await tiles(session)) === count, PATIENCE);
    for (let look = 0; look < 5; look += 1) {
      await pause(200); // eslint-disable-line no-await-in-loop
      assert.equal(await tiles(session), count, 'the people shown'); // eslint-disable-line no-await-in-loop
    }
  };

  await Promise.all(
    sessions.map(({ page }) =>
      page.evaluate((id) => {
        window.location.hash = `#/home/${encodeURIComponent(id)}/`;
      }, roomId)
    )
  );
  step = 'four people come, and two go';
  await callButton(one).click(PATIENCE);
  await join(two);
  await comes(one, 1, 1, 60_000);
  await join(three);
  await comes(one, 2, 2, 60_000);
  await join(four);
  await comes(one, 3, 3, 60_000);
  await leave(three, cleo);
  await leave(four, dan);
  await comes(one, 1, 1);
  await onlyShown(one, 2);

  const lost = [];
  const took = [];
  const slots = [];
  for (let n = 1; n <= joins; n += 1) {
    /* eslint-disable no-await-in-loop */
    step = `one comes and goes, ${n} of ${joins}`;
    const [session, who] = n % 2 ? [three, cleo] : [four, dan];
    const given = (await kept(one)).given.length;
    const clicked = Date.now();
    await join(session);
    const came = await comes(one, 2, 2).then(
      () => true,
      () => false
    );
    if (came) {
      took.push(seconds(Date.now() - clicked));
      await onlyShown(one, 3);
    } else {
      const now = await coming(one);
      lost.push(
        `${n}: ${now.sounds < 2 ? 'no sound' : ''} ${now.pictures < 2 ? 'no picture' : ''}`
      );
    }
    const inCall = await kept(one);
    assert.deepEqual(
      inCall.given
        .slice(given)
        .map(({ kind }) => kind)
        .sort(),
      ['audio', 'video'],
      'the tracks one newcomer brings'
    );
    await leave(session, who);
    await comes(one, 1, 1);
    await onlyShown(one, 2);
    const after = await kept(one);
    assert.equal(after.given.length, given + 2, 'a track given as someone left');
    slots.push(after.offers.at(-1).slots);
    /* eslint-enable no-await-in-loop */
  }
  results.joins = { joins, lost, took: `${Math.min(...took)} to ${Math.max(...took)} s` };
  results.slots = `${slots[0]} to ${slots.at(-1)}`;
  assert.deepEqual(lost, [], 'whoever came was heard and seen');
  assert.equal(slots.at(-1), slots[0], 'slots added while people came and went');

  step = 'the other microphone and camera go off and on';
  await join(three);
  await comes(one, 2, 2);
  await press(three, 'Mute Microphone');
  await comes(one, 1, 2);
  await press(three, 'Unmute Microphone');
  await comes(one, 2, 2);
  await press(three, 'Turn Off Camera');
  await comes(one, 2, 1);
  await press(three, 'Turn On Camera');
  await comes(one, 2, 2);
  results.devices = 'off and on';

  step = 'the other shares a screen';
  await press(three, 'Share Screen');
  await comes(one, 2, 3);
  await press(three, 'Stop Sharing Screen');
  await comes(one, 2, 2);
  await onlyShown(one, 3);
  results.screen = 'shared and stopped';

  step = 'the connection is made again in place';
  const restarted = async (meanwhile) => {
    const { offers, connections } = await kept(one);
    const socket = one.signal.open.at(-1);
    one.signal.held = Boolean(meanwhile);
    await socket.close({ code: 3001, reason: 'dropped by the suite' });
    if (meanwhile) {
      await meanwhile();
      one.signal.held = false;
    }
    await eventually(async () => {
      const now = await kept(one);
      return now.offers.length > offers.length && now.offers.at(-1).ice !== offers.at(-1).ice;
    }, PATIENCE);
    return (await kept(one)).connections - connections;
  };
  results.restarted = { connections: await restarted() };
  await comes(one, 2, 2, 60_000);
  await onlyShown(one, 3);

  step = 'someone leaves while the connection is made again';
  results.leftMeanwhile = { connections: await restarted(() => leave(three, cleo)) };
  await comes(one, 1, 1, 60_000);
  await onlyShown(one, 2);
  await join(four);
  await comes(one, 2, 2);
  await onlyShown(one, 3);
};

const sessions = [];
try {
  await run(sessions);
  console.log(report(scrub, results));
  console.log(`call-slots: ok in ${engine}`);
} catch (error) {
  await Promise.all(
    sessions.map(async (session) => {
      const { given, offers, samples, connections } = (await kept(session)) ?? {};
      console.error(
        `CALL ${session.index}: ${JSON.stringify({
          tiles: await tiles(session).catch(() => undefined),
          connections,
          given: given?.length,
          offers: offers?.slice(-3),
          last: samples?.at(-1)?.slots,
        })}`
      );
      const trouble = session.lines.filter((line) => /^(error|warning)/.test(line));
      console.error(scrub(`TROUBLE ${session.index}: ${trouble.slice(-10).join(' | ')}`));
    })
  );
  console.error(scrub(`FAILED while ${step}: ${error?.stack ?? error}`));
  console.error(`REACHED:\n${report(scrub, results)}`);
  process.exitCode = 1;
} finally {
  proxies.forEach((proxy) => proxy.close());
  await Promise.race([browser.close(), pause(10_000)]);
  process.exit(process.exitCode ?? 0);
}
