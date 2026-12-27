// A picture in the viewer of the iOS app between two real fingers: apart and
// together, with a turn and a drift, with one finger resting, and with one
// lifted and put down again. In every frame the picture is as large as the
// fingers make it, the point of it between them stays there, and the page
// around it is not zoomed.
//
// A transition that begins anew with every movement is shown by WebKit now
// where it began, now where it goes. The rest is as for `ios.app.mjs`, with
// one simulator.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { picture } from './support/mediaFiles.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_IPAD: udid, IOS_TEST_APP: app } = process.env;
if (!homeserver || accounts.length < 1 || !udid || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, one of DIRAC_TEST_ACCOUNTS, IOS_TEST_IPAD and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const shots = process.env.IOS_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { scrub } = scrubber(homeserver);
const PATIENCE = { timeout: 90_000 };

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// In the page: the fingers as they are told, and in each frame the picture as
// it is shown beside what the page has set for it.
const WATCH = `
  const large = () => Array.from(document.querySelectorAll('img[alt="boat.png"]'))
    .find((one) => one.style.transform.startsWith('scale('));
  window.__large = large;
  window.__frames = [];
  let fingers = [];
  const told = (event) => {
    fingers = Array.from(event.touches, ({ clientX, clientY }) => [clientX, clientY]);
  };
  ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((type) =>
    document.addEventListener(type, told, { capture: true, passive: true })
  );
  const each = () => {
    const one = large();
    if (one) {
      const box = one.getBoundingClientRect();
      window.__frames.push({
        fingers,
        shown: [box.x + box.width / 2, box.y + box.height / 2, box.width / one.offsetWidth],
        set: Number(/scale\\(([\\d.]+)/.exec(one.style.transform)[1]),
        page: window.visualViewport.scale,
      });
    }
    requestAnimationFrame(each);
  };
  each();
  return true;`;

const finger = (id, ...actions) => ({
  type: 'pointer',
  id,
  parameters: { pointerType: 'touch' },
  actions,
});
const to = ([x, y], duration = 0) => ({
  type: 'pointerMove',
  duration,
  x: Math.round(x),
  y: Math.round(y),
});
const down = { type: 'pointerDown', button: 0 };
const up = { type: 'pointerUp', button: 0 };
const rest = (duration) => ({ type: 'pause', duration });
/**
 * How much two fingers enlarge between their first places and their last on a
 * screen `width` px wide, whose edge stops a finger sent beyond it.
 */
const enlargement = (width, first, last) => {
  const apart = (fingers) => {
    const [a, b] = fingers.map(([x, y]) => [Math.min(Math.max(x, 0), width - 1), y]);
    return Math.hypot(b[0] - a[0], b[1] - a[1]);
  };
  return apart(last) / apart(first);
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const harbor = await me.createRoom({ name: 'Harbor', preset: 'private_chat' });
  const [w, h] = [1200, 800];
  await me.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.image',
    body: 'boat.png',
    url: await me.upload(picture(w, h)),
    info: { w, h, mimetype: 'image/png' },
  });

  const it = await iosApp({
    url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
    udid,
    app,
    bundleId: process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
    port: Number(process.env.IOS_TEST_PORT ?? 8101),
    derivedData: process.env.IOS_TEST_DERIVED_DATA,
  });
  await it.session.command('POST', '/appium/settings', {
    settings: { waitForIdleTimeout: 0, animationCoolOffTimeout: 0 },
  });
  const shot = async (name) => {
    if (shots) writeFileSync(join(shots, `${name}.png`), await it.screenshot());
  };
  const failures = [];
  const check = (ok, what, seen) => {
    console.log(`${ok ? 'ok ' : 'NOT'} ${what}${ok ? '' : ` ${JSON.stringify(seen)}`}`);
    if (!ok) failures.push(what);
  };

  /** Moves fingers over the picture, and says what was shown meanwhile. */
  const move = async (...fingers) => {
    await it.js('window.__frames.length = 0');
    await it.outside(async () => {
      await it.session.command('POST', '/actions', { actions: fingers });
      await sleep(600);
    });
    await it.toPage();
    return it.js('return window.__frames.splice(0)');
  };
  const middle = ([a, b]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  /** Which point of the picture is at `at`, from its middle in its own pixels. */
  const pointAt = ({ shown }, at) => [(at[0] - shown[0]) / shown[2], (at[1] - shown[1]) / shown[2]];
  const follows = (frames, what, largest) => {
    const behind = frames.filter(({ shown, set }) => Math.abs(shown[2] - set) > 0.01);
    check(behind.length <= 1, `${what}: the picture is as large as the fingers make it`, {
      frames: frames.length,
      behind: behind.length,
      first: behind.slice(0, 3),
    });
    const sizes = frames.map(({ shown }) => shown[2]);
    check(Math.max(...sizes) >= largest, `${what}: it was enlarged`, Math.max(...sizes));
    check(
      frames.every(({ page }) => page === 1),
      `${what}: the page is not zoomed`,
      frames.find(({ page }) => page !== 1)
    );
    // For as long as both fingers are down. A frame can come between the
    // fingers' movement and its being drawn, so the frame before counts too.
    let start;
    const slips = [];
    frames.forEach((frame, index) => {
      if (frame.fingers.length < 2) {
        start = undefined;
        return;
      }
      if (!start) {
        start = pointAt(frame, middle(frame.fingers));
        return;
      }
      const off = [frame, frames[index - 1]].map(({ fingers }) => {
        if (fingers.length < 2) return Infinity;
        const at = middle(fingers);
        const point = pointAt(frame, at);
        return Math.hypot(point[0] - start[0], point[1] - start[1]) * frame.shown[2];
      });
      if (Math.min(...off) > 3) slips.push(Math.round(Math.min(...off)));
    });
    check(slips.length <= 1, `${what}: the point between the fingers stays there`, slips);
  };
  /** From one frame to the next, the farthest that the middle of the picture went. */
  const farthest = (frames) =>
    frames
      .slice(1)
      .reduce(
        (most, { shown }, index) =>
          Math.max(
            most,
            Math.hypot(shown[0] - frames[index].shown[0], shown[1] - frames[index].shown[1])
          ),
        0
      );

  try {
    await it.toPage();
    await it.waitFor('input, button', 'the first login page');
    await it.js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
    await eventually(
      () =>
        it.js(
          `return !!document.querySelector('input[name="usernameInput"]') &&
             Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
             !document.querySelector('[aria-label="Looking for the homeserver…"]');`,
          homeserver
        ),
      { ...PATIENCE, what: "the homeserver's login form" }
    );
    await it.type('input[name="usernameInput"]', accounts[0].user);
    await it.type('input[name="passwordInput"]', accounts[0].password);
    await it.click('button[type="submit"]');
    await it.waitFor(`[data-room-id="${harbor}"]`, 'the room list');
    await it.clickText(`[data-room-id="${harbor}"] *`, 'Harbor');
    const inMessage = '[data-testid="timeline"][data-timeline-placed] img[alt="boat.png"]';
    await it.waitFor(inMessage, 'the picture in its message');
    // The question of a new sign-in is answered by now (`iosApp`).
    await sleep(4_000);
    await it.click(inMessage);
    await it.js(WATCH);
    await eventually(() => it.js('return !!window.__large()?.complete'), {
      ...PATIENCE,
      what: 'the viewer',
    });
    await sleep(600);
    const [x, y] = await it.js(
      `const box = window.__large().getBoundingClientRect();
       return [box.x + box.width / 2, box.y + box.height / 2];`
    );
    const width = await it.js('return window.innerWidth');
    const size = () =>
      it.js(
        'const one = window.__large(); return one.getBoundingClientRect().width / one.offsetWidth;'
      );

    follows(
      await move(
        finger('a', to([x - 60, y]), down, rest(60), to([x - 200, y], 1_600), rest(200), up),
        finger('b', to([x + 60, y]), down, rest(60), to([x + 200, y], 1_600), rest(200), up)
      ),
      'slowly apart',
      3
    );
    await shot('apart');
    follows(
      await move(
        finger('a', to([x - 200, y]), down, rest(60), to([x - 60, y], 1_600), rest(200), up),
        finger('b', to([x + 200, y]), down, rest(60), to([x + 60, y], 1_600), rest(200), up)
      ),
      'slowly together',
      3
    );
    check(Math.abs((await size()) - 1) < 0.1, 'together again it is about whole', await size());

    follows(
      await move(
        finger(
          'a',
          to([x + 40, y - 90]),
          down,
          rest(60),
          to([x, y], 700),
          to([x - 20, y + 60], 700),
          up
        ),
        finger(
          'b',
          to([x + 200, y - 90]),
          down,
          rest(60),
          to([x + 260, y - 60], 700),
          to([x + 300, y - 20], 700),
          up
        )
      ),
      'beside the middle, with a turn and a drift',
      // A narrow phone has no room for more, and there it has to be all of it.
      Math.min(
        1.5,
        0.97 *
          enlargement(
            width,
            [
              [x + 40, y - 90],
              [x + 200, y - 90],
            ],
            [
              [x - 20, y + 60],
              [x + 300, y - 20],
            ]
          )
      )
    );
    follows(
      await move(
        finger('a', to([x - 60, y + 40]), down, rest(1_300), up),
        finger('b', to([x + 60, y + 40]), down, rest(60), to([x + 150, y + 60], 1_200), up)
      ),
      'one finger rests',
      2
    );
    const lifted = await move(
      finger(
        'a',
        to([x - 100, y]),
        down,
        rest(60),
        to([x - 80, y], 500),
        rest(400),
        to([x - 60, y], 500),
        up
      ),
      finger(
        'b',
        to([x + 100, y]),
        down,
        rest(60),
        to([x + 80, y], 500),
        up,
        to([x + 200, y]),
        rest(400),
        down,
        to([x + 180, y], 500),
        up
      )
    );
    follows(lifted, 'a finger lifted and put down again', 1);
    check(farthest(lifted) < 60, 'and nothing jumps as it goes and comes', farthest(lifted));

    const before = await size();
    const alone = await move(
      finger('a', to([x, y]), down, rest(60), to([x + 120, y + 60], 500), up)
    );
    const [[fromX, fromY], [toX, toY]] = [alone[0].shown, alone.at(-1).shown];
    check(
      Math.abs(toX - fromX - 120) < 12 && Math.abs(toY - fromY - 60) < 12,
      'one finger moves it as far as it goes',
      [toX - fromX, toY - fromY]
    );
    check(Math.abs((await size()) - before) < 0.01, 'and leaves it as large', await size());
    await shot('moved');
  } catch (error) {
    await shot('failed').catch(() => undefined);
    throw error;
  } finally {
    await it.end().catch(() => undefined);
  }
  assert.deepEqual(failures, []);
};

try {
  await run();
} catch (error) {
  console.error(scrub(String(error?.stack ?? error)));
  process.exit(1);
}
console.log('ios-pinch: ok');
