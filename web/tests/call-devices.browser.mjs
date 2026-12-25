// A call's microphone and camera buttons show what is really sent: with the
// microphone, the camera or both refused as a call starts with both on, and
// with devices that are taken away during a call and refused from then on. The
// one that is not refused is sent, a refused one shows as off and stays so
// when it is refused again, and is sent once it is allowed. So it is with a
// device another program holds. While a phone call holds the call nothing is
// sent, also of a call that begins so, and afterwards what the user has on.
// The real app and Element Call, with invented devices, and a second person in
// the call.
//
// "Sent" is what comes out at that person's: the energy of the decoded sound
// and the frames of the decoded picture, while they go on growing.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two)
//   CALL_TEST_BROWSER            chromium (default), firefox or webkit; the
//                                second person's is always Chromium
//   DIRAC_TEST_RTC_FOCUS         the JWT service
//   BACKEND_TEST_URL             the app (default http://127.0.0.1:8096)
//   CALL_TEST_PORT_BASE          two free ports from here (default 8713)
//   CALL_TEST_SCREENSHOTS        a folder for captures of a failure

import assert from 'node:assert/strict';
import * as engines from 'playwright-core';
import { allowCalls, device, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { scrubber } from './support/scrub.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const engine = process.env.CALL_TEST_BROWSER ?? 'chromium';
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const port = Number(process.env.CALL_TEST_PORT_BASE ?? 8713);
const shots = process.env.CALL_TEST_SCREENSHOTS;
if (!homeserver || accounts.length < 2 || !focus) {
  console.error(
    'call-devices: DIRAC_TEST_HOMESERVER, DIRAC_TEST_RTC_FOCUS and two DIRAC_TEST_ACCOUNTS are needed'
  );
  process.exit(1);
}

const { scrub, learn } = scrubber(homeserver);
learn(focus);
const PATIENCE = { timeout: 60_000 };
const [me, friend] = await Promise.all(
  accounts.slice(0, 2).map((account) => device(homeserver, account))
);
const room = await me.createRoom({
  name: 'Corner',
  preset: 'private_chat',
  invite: [friend.userId],
});
await allowCalls(me, room);
await friend.join(room);
const proxies = await Promise.all(
  [port, port + 1].map((one) => startRtcProxy({ homeserver, focus, port: one }))
);

/** Invented devices, and nobody asked for them. */
const launch = {
  chromium: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
  firefox: {
    firefoxUserPrefs: {
      'media.navigator.streams.fake': true,
      'media.navigator.permission.disabled': true,
      'media.autoplay.default': 0,
      // The test's call server may be on this machine.
      'media.peerconnection.ice.loopback': true,
      'media.peerconnection.ice.obfuscate_host_addresses': false,
    },
  },
  webkit: {},
};
const start = (name) => engines[name].launch({ headless: true, ...launch[name] });
const theirs = await start('chromium');
const mine = engine === 'chromium' ? theirs : await start(engine);

/**
 * In Element Call's frame: `__refused` names the devices that are not to be had,
 * with the error a browser gives for it, `__slow` delays what it is told and
 * `__slowOffers` how it publishes, `__given` keeps the tracks it was
 * given and `__peers` its connections.
 */
const setDevices = (refused) => {
  const frame = /** @type {any} */ (window);
  if (!frame.location.pathname.includes('/element-call/')) return;
  Object.assign(frame, {
    __refused: refused,
    __given: [],
    __peers: [],
    __slow: 0,
    __slowOffers: 0,
  });
  // What it is asked to have its devices at reaches Element Call `__slow` ms late.
  frame.addEventListener(
    'message',
    (event) => {
      const { data, origin, source } = event;
      if (!frame.__slow || !event.isTrusted || data?.action !== 'io.element.device_mute') return;
      if (data.api !== 'toWidget') return;
      event.stopImmediatePropagation();
      setTimeout(
        () => frame.dispatchEvent(new MessageEvent('message', { data, origin, source })),
        frame.__slow
      );
    },
    true
  );
  const Native = frame.RTCPeerConnection;
  frame.RTCPeerConnection = class extends Native {
    constructor(...given) {
      super(...given);
      frame.__peers.push(this);
    }

    async setLocalDescription(...given) {
      if (frame.__slowOffers) {
        await new Promise((resolve) => {
          setTimeout(resolve, frame.__slowOffers);
        });
      }
      return super.setLocalDescription(...given);
    }
  };
  const { mediaDevices } = frame.navigator;
  const ask = mediaDevices.getUserMedia.bind(mediaDevices);
  mediaDevices.getUserMedia = async (wanted) => {
    const refusal = Object.entries(frame.__refused).find(([one]) => wanted[one]);
    if (refusal) throw new DOMException('Not to be had', refusal[1]);
    const stream = await ask(wanted);
    stream.getTracks().forEach((track) => {
      // Firefox delivers no `ended` that a script makes up: who listens is told directly.
      const listeners = new Set();
      const listen = track.addEventListener.bind(track);
      const stopListening = track.removeEventListener.bind(track);
      track.addEventListener = (type, listener, options) => {
        if (type === 'ended') listeners.add(listener);
        listen(type, listener, options);
      };
      track.removeEventListener = (type, listener, options) => {
        if (type === 'ended') listeners.delete(listener);
        stopListening(type, listener, options);
      };
      frame.__given.push({ track, listeners });
    });
    return stream;
  };
};

const frameOf = (page) => page.frames().find((each) => each.url().includes('/element-call/'));

/**
 * Signs an account in and joins the room's call, with the microphone and the camera on;
 * `meanwhile` is done before the press, and what it gives after it.
 */
const joinCall = async (browser, index, refused, meanwhile) => {
  const through = `http://127.0.0.1:${port + index}`;
  const { userId } = [me, friend][index];
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...((browser === theirs || engine === 'webkit') && {
      permissions: ['microphone', 'camera'],
    }),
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
  await context.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  await context.addInitScript(setDevices, refused);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(through)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[index].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[index].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL((url) => !url.hash.startsWith('#/login'), PATIENCE);
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, room);
  const done = meanwhile && (await meanwhile(page));
  // Where the call is on already, its screen offers to join it.
  await page
    .locator('[data-testid="room-call"]')
    .or(page.getByRole('button', { name: 'Join Call' }))
    .first()
    .click(PATIENCE);
  await done?.();
  await page.locator('button[aria-label$="Microphone"]').first().waitFor(PATIENCE);
  return { context, page };
};

const other = await joinCall(theirs, 1, {});
/** What came out at the other person's so far. */
const received = () =>
  frameOf(other.page).evaluate(async () => {
    const sum = { audio: 0, video: 0 };
    const all = await Promise.all(
      /** @type {any} */ (window).__peers.map((peer) => peer.getStats())
    );
    all.forEach((stats) =>
      stats.forEach((entry) => {
        if (entry.type !== 'inbound-rtp') return;
        sum[entry.kind] +=
          (entry.kind === 'audio' ? entry.totalAudioEnergy : entry.framesDecoded) ?? 0;
      })
    );
    return sum;
  });

/** Does to the call what a phone's shell asks for, all at once: `hold`, `resume` and others. */
const does = (page, ...what) =>
  page.evaluate(async (names) => {
    const path = '/tests/support/runningCall.ts';
    const { runningCall } = await import(path);
    names.forEach((name) => runningCall().control[name]());
  }, what);

const inCall = async (refused, act, meanwhile) => {
  const { context, page } = await joinCall(mine, 0, refused, meanwhile);
  /** What Dirac's buttons show, what Element Call's do, and what the other gets in 1.5 s. */
  const now = async () => {
    const before = await received();
    await page.waitForTimeout(1_500);
    const after = await received();
    const shows = (label) => page.locator(`button[aria-label="${label}"]`).count();
    const own = (id) =>
      frameOf(page)?.evaluate(
        (one) =>
          document.querySelector(`[data-testid="${one}"]`)?.getAttribute('aria-checked') === 'true',
        id
      );
    return {
      shown: {
        audio: (await shows('Turn Off Microphone')) > 0,
        video: (await shows('Stop Camera')) > 0,
      },
      element: { audio: await own('incall_mute'), video: await own('incall_videomute') },
      // The beep's energy, not the dither of a silent decoder.
      sent: { audio: after.audio - before.audio > 1e-5, video: after.video > before.video },
    };
  };
  const is = async (audio, video, what) => {
    const wanted = { audio, video };
    const all = { shown: wanted, element: wanted, sent: wanted };
    const deadline = Date.now() + 25_000;
    let seen;
    do {
      // eslint-disable-next-line no-await-in-loop
      seen = await now();
    } while (JSON.stringify(seen) !== JSON.stringify(all) && Date.now() < deadline);
    assert.deepEqual(seen, all, what);
    // It is no passing state.
    assert.deepEqual(await now(), all, `${what}, and stays so`);
  };
  const press = (label) => page.locator(`button[aria-label="${label}"]`).first().click(PATIENCE);
  const refuse = (devices) =>
    frameOf(page).evaluate((list) => {
      /** @type {any} */ (window).__refused = list;
    }, devices);
  /** The devices are gone from under the call, as when a permission is withdrawn. */
  const takeAway = () =>
    frameOf(page).evaluate(() =>
      /** @type {any} */ (window).__given
        .filter(({ track }) => track.readyState === 'live')
        .forEach(({ track, listeners }) => {
          track.stop();
          [...listeners].forEach((listener) => listener.call(track, new Event('ended')));
        })
    );
  /** A key pressed in the call itself, which has shortcuts of its own. */
  const key = async (name) => {
    await page.locator('iframe[title="Call Embed"]').focus(PATIENCE);
    await frameOf(page).evaluate(() => window.focus());
    await page.keyboard.press(name);
  };
  const notice = page.getByTestId('refused-devices');
  /** The user is told `text`, or nothing. */
  const tells = async (text) => {
    if (!text) await notice.waitFor({ state: 'detached', timeout: 10_000 });
    else await notice.getByText(text).waitFor({ timeout: 10_000 });
    assert.ok((await notice.count()) <= 1, 'told once');
  };
  const place = () => page.getByRole('button', { name: 'End' }).first().boundingBox();
  /** The notice goes, for good, and the call's buttons stay where they are. */
  const dismiss = async () => {
    const before = await place();
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    await tells(undefined);
    assert.deepEqual(await place(), before, 'the buttons stay where they are');
  };
  /** The notice at a phone's width. */
  const onPhone = async () => {
    await page.setViewportSize({ width: 390, height: 780 });
    const box = await notice.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, 'the notice fits a phone');
    const end = await place();
    assert.ok(end && end.y + end.height <= 780 && end.y >= box.y + box.height, 'above the buttons');
    if (shots) await page.screenshot({ path: `${shots}/call-devices-phone.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
    // Beside the room list the call's page has no way back to it.
    await page
      .getByRole('button', { name: 'Back', exact: true })
      .waitFor({ state: 'detached', ...PATIENCE });
    await page.waitForTimeout(500);
    if (shots) await page.screenshot({ path: `${shots}/call-devices-wide.png` });
  };
  /** Whether the others can be heard, and how many devices the browser gave this frame. */
  const hears = () =>
    frameOf(page).evaluate(() =>
      Array.from(document.querySelectorAll('audio')).some(({ muted }) => !muted)
    );
  const given = () => frameOf(page).evaluate(() => /** @type {any} */ (window).__given.length);
  const phone = (...what) => does(page, ...what);
  const slow = (ms) =>
    frameOf(page).evaluate((time) => {
      /** @type {any} */ (window).__slow = time;
    }, ms);
  const publishSlowly = (ms) =>
    frameOf(page).evaluate((time) => {
      /** @type {any} */ (window).__slowOffers = time;
    }, ms);
  /** Waits until the browser has given the frame `count` devices. */
  const isGiven = async (count) => {
    const deadline = Date.now() + 15_000;
    // eslint-disable-next-line no-await-in-loop
    while ((await given()) < count && Date.now() < deadline) await page.waitForTimeout(50);
    assert.equal(await given(), count);
  };
  /** How many devices run as the user first reads that the call is on hold, and how soon that is. */
  const heldAt = () =>
    page.evaluate(async () => {
      const path = '/tests/support/runningCall.ts';
      const { runningCall } = await import(path);
      const read = new Promise((resolve) => {
        const look = () => {
          if (!document.querySelector('[data-testid="held-call"]')) return false;
          resolve(undefined);
          return true;
        };
        const watch = new MutationObserver(() => look() && watch.disconnect());
        watch.observe(document.body, { childList: true, subtree: true });
      });
      const { contentWindow } = /** @type {any} */ (
        document.querySelector('iframe[title="Call Embed"]')
      );
      const asked = performance.now();
      runningCall().control.hold();
      await read;
      return {
        after: performance.now() - asked,
        live: contentWindow.__given.filter(
          ({ track }) => track.readyState === 'live' && track.enabled
        ).length,
      };
    });
  try {
    await act({
      is,
      press,
      key,
      refuse,
      takeAway,
      tells,
      dismiss,
      onPhone,
      phone,
      hears,
      given,
      slow,
      heldAt,
      publishSlowly,
      isGiven,
    });
  } catch (error) {
    if (shots)
      await page.screenshot({
        path: `${shots}/call-devices-${Object.entries(refused).flat().join('-')}.png`,
      });
    throw error;
  } finally {
    // One that is gone without a goodbye stays in the room's call, and Element Call mutes who joins
    // a call of more than a few.
    await page
      .locator('button', { hasText: /^End$/ })
      .first()
      .click({ timeout: 15_000 })
      .then(() =>
        page.locator('iframe[title="Call Embed"]').waitFor({ state: 'detached', timeout: 15_000 })
      )
      .catch(() => undefined);
    await context.close();
  }
};

let failed = false;
const only = process.env.CALL_TEST_ONLY;
const check = async (what, refused, act, meanwhile = undefined) => {
  if (only && !what.includes(only)) return;
  try {
    await inCall(refused, act, meanwhile);
    console.log(`ok  ${what}`);
  } catch (error) {
    failed = true;
    console.error(`NOT ${what}\n${scrub(String(error?.stack ?? error))}`);
  }
};

const NO = 'NotAllowedError';
const HELD = 'NotReadableError';

await check('nothing refused: both are sent', {}, async (call) => {
  await call.is(true, true, 'both on');
  await call.press('Turn Off Microphone');
  await call.is(false, true, 'muted');
});

await check('the camera refused: the microphone is sent', { video: NO }, async (call) => {
  await call.is(true, false, 'the microphone alone');
  await call.tells('Camera blocked.');
  await call.onPhone();
  await call.dismiss();
  await call.press('Turn Off Microphone');
  await call.press('Turn On Microphone');
  await call.is(true, false, 'the microphone off and on');
  await call.tells(undefined);
  await call.press('Start Camera');
  await call.tells('Camera blocked.');
  await call.is(true, false, 'refused again');
  await call.refuse({});
  await call.press('Start Camera');
  await call.is(true, true, 'allowed now');
  await call.tells(undefined);
});

await check('the microphone refused: it shows as off', { audio: NO }, async (call) => {
  await call.is(false, true, 'the camera alone');
  await call.press('Turn On Microphone');
  await call.is(false, true, 'refused again');
  await call.dismiss();
  await call.key('m');
  await call.tells('Microphone blocked.');
  await call.is(false, true, 'refused after the shortcut');
  await call.refuse({});
  await call.key('m');
  await call.is(true, true, 'allowed now');
  await call.tells(undefined);
});

await check('both refused: neither shows as on', { audio: NO, video: NO }, async (call) => {
  await call.is(false, false, 'nothing');
  await call.tells('Microphone and camera blocked.');
  await call.refuse({});
  await call.press('Turn On Microphone');
  await call.is(true, false, 'the microphone allowed now');
});

await check('the camera held by another program', { video: HELD }, async (call) => {
  await call.is(true, false, 'the microphone alone');
  await call.tells('Dirac can’t use the camera.');
});

await check('taken away in the call: both go off', {}, async (call) => {
  await call.is(true, true, 'both on');
  await call.refuse({ audio: NO, video: NO });
  await call.takeAway();
  await call.is(false, false, 'gone');
  await call.refuse({});
  await call.press('Turn On Microphone');
  await call.press('Start Camera');
  await call.is(true, true, 'and back');
});

await check('a phone call holds the call', {}, async (call) => {
  await call.is(true, true, 'both on');
  assert.equal(await call.hears(), true);
  await call.phone('hold');
  await call.is(false, false, 'held');
  assert.equal(await call.hears(), false);
  await call.key('m');
  await call.key('v');
  await call.is(false, false, 'its keys do nothing');
  await call.phone('resume');
  await call.is(true, true, 'as it was');
  assert.equal(await call.hears(), true);
  await call.phone('hold', 'resume', 'hold');
  await call.is(false, false, 'held again at once');
  await call.phone('resume');
  await call.is(true, true, 'as it was again');
  await call.phone('toggleMicrophone', 'hold');
  await call.is(false, false, 'muted right before it');
  await call.phone('resume');
  await call.is(false, true, 'and muted still');
  await call.tells(undefined);
});

await check('a phone call while Element Call is slow', {}, async (call) => {
  await call.is(true, true, 'both on');
  const quick = await call.heldAt();
  assert.equal(quick.live, 0, 'nothing is sent once the user reads of the hold');
  await call.phone('resume');
  await call.is(true, true, 'as it was');
  await call.slow(3_000);
  const { live, after } = await call.heldAt();
  assert.equal(live, 0, 'nor without a word of Element Call');
  assert.ok(after < 1_500, `within ${Math.round(after)} ms`);
  await call.is(false, false, 'held');
  await call.phone('resume');
  await call.is(true, true, 'both come back');
  // Over before Element Call has heard of it.
  await call.heldAt();
  await call.phone('resume');
  await call.is(true, true, 'and again');
});

await check('a phone call shorter than the microphone takes', { audio: NO }, async (call) => {
  await call.is(false, true, 'the camera alone');
  const before = await call.given();
  await call.refuse({});
  await call.publishSlowly(4_000);
  await call.press('Turn On Microphone');
  await call.isGiven(before + 1);
  assert.equal((await call.heldAt()).live, 0, 'also the one that is being turned on');
  await call.phone('resume');
  await call.publishSlowly(0);
  await call.is(true, true, 'the microphone is heard after it');
});

/**
 * Has the first two attempts fail, and does `then` before the third. Each asks for its token
 * twice: at /get_token, then as older services are asked.
 */
const beforeTheThird = (then) => async (page) => {
  await page.evaluate(() => {
    /** @type {any} */ (window).__refusals = 4;
  });
  await page.addInitScript((service) => {
    const app = /** @type {any} */ (window.top);
    const fetchResource = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      // Read without a request of its own, which would take the body out of this one.
      const asked = typeof input === 'object' && 'method' in input ? input : undefined;
      const url = asked?.url ?? String(input);
      const method = init?.method ?? asked?.method;
      if (!app.__refusals || method !== 'POST' || !url.startsWith(service)) {
        return fetchResource(input, init);
      }
      app.__refusals -= 1;
      return Response.json(
        { errcode: 'M_UNAUTHORIZED', error: 'refused by the test' },
        { status: 401 }
      );
    };
  }, new URL(focus).origin);
  const second = page.waitForEvent('console', {
    predicate: (message) => message.text().startsWith('Call attempt 2 of 3 failed'),
    timeout: 120_000,
  });
  return async () => {
    await second;
    await does(page, 'hold');
    await page.evaluate(then);
  };
};

await check(
  'a call that begins during a phone call',
  {},
  async (call) => {
    await call.is(false, false, 'held from its first moment');
    assert.equal(await call.given(), 0, 'it got no device at any time');
    assert.equal(await call.hears(), false);
    await call.tells(undefined);
    await call.phone('resume');
    await call.is(true, true, 'on once it is over');
    assert.equal(await call.hears(), true);
    await call.phone('hold');
    await call.is(false, false, 'held once more');
  },
  beforeTheThird(async () => {
    const path = '/tests/support/runningCall.ts';
    const { untilCall } = await import(path);
    await untilCall((call) => call?.connected && call.joined && !call.error);
  })
);

await check(
  'a phone call that ends as the call begins',
  {},
  async (call) => call.is(true, true, 'as without it'),
  beforeTheThird(async () => {
    const path = '/tests/support/runningCall.ts';
    const { runningCall, untilCall } = await import(path);
    const before = runningCall();
    (await untilCall((call) => call && call !== before)).control.resume();
  })
);

await mine.close();
await theirs.close();
await Promise.all(proxies.map((proxy) => proxy.close()));
if (failed) process.exit(1);
console.log('call-devices: ok');
process.exit(0);
