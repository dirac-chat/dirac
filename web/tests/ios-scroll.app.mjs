// Scrolling a long room in the iOS app with real flicks: back through history
// while older rows mount, forward again while newer ones do, with messages
// arriving meanwhile, with the keyboard, from a linked message, and up to the
// room's first message. The view never jumps: from one frame to the next it
// moves on by a few messages at most, and only the way it was flicked.
//
// iOS moves a flicked view on a track of its own and puts it back there one
// frame after the page has set a position (see `timelinePlace.ts`). No browser
// that Playwright drives does this, so this can only be seen in the app.
// The rest is as for `ios.app.mjs`, with one simulator. An iPhone is held
// upright: on its side a flick's way is too short for the driver, and too few
// messages fit for the numbers here.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { device, png } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_IPAD: udid, IOS_TEST_APP: app } = process.env;
if (!homeserver || accounts.length < 2 || !udid || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, IOS_TEST_IPAD and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const shots = process.env.IOS_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { scrub } = scrubber(homeserver);
const PATIENCE = { timeout: 90_000 };
const TIMELINE = '[data-testid="timeline"]';
const COMPOSER = '[data-editable-name="RoomInput"]';
const MESSAGES = 420;
/** How many messages the view may move on by from one frame to the next. */
const MOST_AT_ONCE = 25;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// In the page: which messages are in view in each frame, by their number.
const WATCH = `
  window.__numbers = new Map(arguments[0].map((id, number) => [id, number]));
  window.__look = () => {
    const scroll = document.querySelector('${TIMELINE}');
    if (!scroll) return null;
    const view = scroll.getBoundingClientRect();
    const seen = [];
    scroll.querySelectorAll('[data-message-id]').forEach((row) => {
      const number = window.__numbers.get(row.getAttribute('data-message-id'));
      if (number === undefined) return;
      const box = row.getBoundingClientRect();
      if (box.bottom > view.top && box.top < view.bottom) seen.push([number, Math.round(box.top - view.top)]);
    });
    seen.sort((a, b) => a[0] - b[0]);
    return seen;
  };
  if (!window.__frames) {
    window.__frames = [];
    const each = () => {
      const seen = window.__look();
      if (seen) window.__frames.push(seen.length ? [seen[0][0], seen[seen.length - 1][0]] : []);
      requestAnimationFrame(each);
    };
    each();
  }
  return true;`;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const harbor = await me.createRoom({ name: 'Harbor', preset: 'public_chat' });
  await friend.join(harbor);
  const pictures = await Promise.all(
    [240, 480, 900].map(async (size, i) => ({
      size,
      url: await friend.upload(png(size, [60 + 60 * i, 120, 200 - 60 * i])),
    }))
  );
  const events = [];
  for (let i = 0; i < MESSAGES; i += 1) {
    const { size, url } = pictures[i % 3];
    const info = { w: size, h: size, mimetype: 'image/png' };
    // Every other picture does not say how large it is.
    const content =
      i % 5 === 2
        ? { msgtype: 'm.image', body: 'boat.png', url, ...(i % 2 ? { info } : {}) }
        : { msgtype: 'm.text', body: `Boat ${i} is in${', and out again'.repeat((i * 7) % 23)}` };
    // eslint-disable-next-line no-await-in-loop
    events.push(await (i % 2 ? friend : me).sendEvent(harbor, 'm.room.message', content));
  }

  const it = await iosApp({
    url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
    udid,
    app,
    bundleId: process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
    port: Number(process.env.IOS_TEST_PORT ?? 8101),
    derivedData: process.env.IOS_TEST_DERIVED_DATA,
  });
  // Else the driver waits after each flick until nothing moves any more.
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

  const look = () => it.js('return window.__look()');
  const frames = () => it.js('return window.__frames.splice(0)');
  /**
   * Flicks the timeline `times` times, each while the last still runs on.
   *
   * @param {number} times
   * @param {boolean} back
   * @param {(flick: number) => Promise<unknown>} [meanwhile] after each flick
   */
  const flick = async (times, back, meanwhile = undefined) => {
    const view = await it.js(
      `const box = document.querySelector(arguments[0]).getBoundingClientRect();
       return [box.x + box.width * 0.7, box.y + box.height * 0.3, box.y + box.height * 0.7];`,
      TIMELINE
    );
    const [x, high, low] = view;
    await frames();
    await it.outside(async () => {
      for (let i = 0; i < times; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await it.native('dragFromToWithVelocity', {
          fromX: x,
          fromY: back ? high : low,
          toX: x,
          toY: back ? low : high,
          pressDuration: 0,
          holdDuration: 0,
          velocity: 6000,
        });
        // eslint-disable-next-line no-await-in-loop
        await meanwhile?.(i);
      }
      await sleep(3_500);
    });
    await it.toPage();
    return frames();
  };
  /** Says whether the view went on steadily, frame by frame, the way it was flicked. */
  const steady = (seen, back, what, least) => {
    const jumps = [];
    let last;
    seen.forEach(([first, end]) => {
      if (first === undefined) return;
      if (last) {
        const by = first - last[0];
        if (Math.abs(by) > MOST_AT_ONCE || (back ? by > 1 : by < -1)) jumps.push([last[0], first]);
      }
      last = [first, end];
    });
    check(jumps.length === 0, `${what}: no jump`, jumps.slice(0, 6));
    const shown = seen.filter(([first]) => first !== undefined);
    const went = Math.abs(shown[shown.length - 1][0] - shown[0][0]);
    check(went >= least, `${what}: goes on (${went} messages)`, { went, least });
  };
  /** Says whether what is read stands where it stood after `act`. */
  const stays = async (what, act) => {
    const before = await look();
    // The second message in view: the first may be cut off by the edge.
    const [number, top] = before[1] ?? before[0];
    await act();
    const now = (await look()).find(([other]) => other === number);
    check(!!now && Math.abs(now[1] - top) <= 1, what, { number, top, now });
  };

  try {
    await it.toPage();
    if (await it.js('return Math.min(screen.width, screen.height) < 600'))
      await it.turn('PORTRAIT');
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
    await it.waitFor(`${TIMELINE}[data-timeline-placed] [data-message-id]`, 'the messages');
    await it.js(WATCH, events);
    // The question of a new sign-in is answered by now (`iosApp`).
    await sleep(4_000);

    const newest = events.length - 1;
    const atNewest = async () => (await look()).some(([number]) => number === newest);
    check(await atNewest(), 'the room opens at its newest message', await look());

    steady(await flick(7, true), true, 'flicks back', 90);
    await shot('back');
    await stays('at rest after flicks nothing moves', () => sleep(1_000));
    await stays('a message that arrives does not move what is read', async () => {
      await friend.send(harbor, 'Late boat');
      await sleep(2_000);
    });

    const during = await flick(4, true, async (i) => {
      if (i < 3) await friend.send(harbor, `Boat in the night ${i}`);
    });
    steady(during, true, 'flicks back while messages arrive', 40);

    steady(await flick(6, false), false, 'flicks forward', 60);
    await stays('at rest after flicks forward nothing moves', () => sleep(1_000));

    const tap = async (css) => {
      const [x, y] = await it.js(
        `const box = document.querySelector(arguments[0]).getBoundingClientRect();
         return [box.x + Math.min(40, box.width / 2), box.y + box.height / 2];`,
        css
      );
      await it.outside(async () => {
        const [page] = await it.session.find('XCUIElementTypeWebView', 'class name');
        await it.native('tap', { elementId: page, x, y });
        await sleep(2_000);
      });
      await it.toPage();
    };
    await stays('the keyboard does not move what is read', () => tap(COMPOSER));
    await shot('keyboard');
    await stays('nor does its going', async () => {
      await it.js('document.activeElement?.blur()');
      await sleep(1_500);
    });

    await it.clickText('button *', 'Jump to Latest');
    await sleep(1_000);
    const gap = () =>
      it.js(
        `const scroll = document.querySelector(arguments[0]);
         const rows = scroll.querySelectorAll('[data-message-id]');
         return Math.round(scroll.getBoundingClientRect().bottom - rows[rows.length - 1].getBoundingClientRect().bottom);`,
        TIMELINE
      );
    const under = await gap();
    check(under >= 0 && under < 80, 'Jump to Latest shows the newest message', under);
    // The flick still runs on as the button is touched, and must not take the
    // view away again.
    const [jumpX, jumpY] = await it.js(
      `const scroll = document.querySelector(arguments[0]).getBoundingClientRect();
       return [scroll.x + scroll.width / 2, scroll.bottom];`,
      TIMELINE
    );
    await flick(2, true, async (i) => {
      if (i === 0) return;
      const [page] = await it.session.find('XCUIElementTypeWebView', 'class name');
      await it.native('tap', { elementId: page, x: jumpX, y: jumpY - 28 });
    });
    check(
      (await gap()) === under,
      'Jump to Latest works while a flick runs on',
      await gap().catch(String)
    );

    await friend.send(harbor, 'The last boat\nand its\ncrew');
    await eventually(() => it.js(`return document.body.innerText.includes('The last boat')`), {
      ...PATIENCE,
      what: 'the new message',
    });
    await sleep(1_000);
    check((await gap()) === under, 'at the newest message the view follows', await gap());

    await it.js(
      'location.hash = arguments[0]',
      `#/home/${encodeURIComponent(harbor)}/${encodeURIComponent(events[150])}`
    );
    await eventually(async () => (await look())?.some(([number]) => number === 150), {
      ...PATIENCE,
      what: 'the linked message',
    });
    await sleep(2_500);
    check(
      (await look()).some(([number, top]) => number === 150 && top > 100 && top < 1_000),
      'a linked message is in the middle of the view',
      await look()
    );
    steady(await flick(6, false), false, 'flicks forward from a linked message', 25);
    steady(await flick(6, true), true, 'flicks back past a linked message', 25);

    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (await it.js(`return !!document.querySelector('[data-room-intro]')`)) break;
      // eslint-disable-next-line no-await-in-loop
      steady(await flick(6, true), true, `flicks to the start (${i + 1})`, 0);
    }
    await flick(4, true);
    const first = await look();
    check(first[0]?.[0] === 0, 'the first message of the room is reached', first.slice(0, 3));
    await stays('at the start of the room nothing moves', () => sleep(1_000));
    await shot('start');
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
console.log('ios-scroll: ok');
