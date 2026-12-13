// A message swiped to the left with a finger is answered, on a phone's screen
// (Chromium's touch emulation, real touch events), in the real app against a
// real homeserver:
// - the message follows the finger with the reply icon beside it, nothing
//   else moves, and letting go past the threshold starts the reply: to
//   another's message and one's own, in both message layouts, in a thread;
// - let go earlier, brought back, joined by a second finger or taken by the
//   system, it springs back and nothing is answered;
// - scrolling with a drift to the left scrolls, a swipe to the right still
//   goes back to the list, a wide code block scrolls sideways;
// - links, reactions, the long press menu and the double tap are as before;
// - what cannot be answered does not move, and the mouse moves nothing.
//
// `ROOM_TEST_SCREENSHOT` names a directory for captures of a held swipe. It
// needs what the `app` suite needs, and two accounts.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  say,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const captures = process.env.ROOM_TEST_SCREENSHOT;
const PATIENCE = { timeout: 60_000 };
const errors = [];

const seed = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, { displayname: 'Robin' });
  await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
    displayname: 'Casey',
  });
  const room = await me.createRoom({ name: 'Harbor', preset: 'public_chat' });
  await friend.join(room);
  for (let index = 1; index <= 30; index += 1) {
    await friend.send(room, `Tide table, page ${index}`);
  }
  const root = await friend.send(room, 'Who brings the paddles?');
  const inThread = await friend.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: 'There are two in the shed',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: root,
      is_falling_back: true,
      'm.in_reply_to': { event_id: root },
    },
  });
  const wide = `const route = [${Array.from({ length: 30 }, (_, i) => `"buoy ${i}"`).join(', ')}];`;
  await friend.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: wide,
    format: 'org.matrix.custom.html',
    formatted_body: `<pre><code class="language-js">${wide}</code></pre>`,
  });
  const link = await friend.send(room, 'https://harbor.example.org/a/map/of/the/whole/bay');
  const liked = await friend.send(room, 'Coffee before we leave?');
  await friend.sendEvent(room, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: liked, key: '☕' },
  });
  const theirs = await friend.send(room, 'The ferry leaves at nine, meet at the pier?');
  const mine = await me.send(room, 'I will be there ten minutes early');

  const quiet = await friend.createRoom({
    name: 'Notice Board',
    preset: 'public_chat',
    power_level_content_override: { events_default: 50 },
  });
  await friend.send(quiet, 'The pier is closed on Monday');
  await me.join(quiet);
  return { me, friend, room, quiet, root, inThread, link, theirs, mine };
};

const run = async (page) => {
  const seeded = await seed();
  const { friend, me, room, quiet } = seeded;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, points) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x, y], id) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 1 })),
    });
  // The first: a later one may quote it.
  const rowOf = (text) =>
    page.getByTestId('timeline').locator('[data-item-id]', { hasText: text }).first();
  const icon = page.getByTestId('swipe-reply');
  const replyBar = page.getByRole('button', { name: 'Cancel reply' });
  /** How far each row of the timeline is from its place, those that are. */
  const moved = () =>
    page
      .getByTestId('timeline')
      .evaluate((timeline) =>
        [...timeline.querySelectorAll('[data-item-id]')]
          .map((row) => new DOMMatrix(getComputedStyle(row).transform).m41)
          .filter((x) => x !== 0)
      );
  const scrollTop = () => page.getByTestId('timeline').evaluate((timeline) => timeline.scrollTop);
  /** Waits until no row is on its way. */
  const settled = () =>
    eventually(async () => (await moved()).length === 0 && (await icon.count()) === 0, PATIENCE);
  /**
   * Where to put a finger on an element: near its right side, as a thumb is.
   * @returns {Promise<[number, number]>}
   */
  const thumbOn = async (locator, share = 0.75) => {
    const box = await locator.boundingBox();
    assert.ok(box, 'not on screen');
    return [box.x + box.width * share, box.y + box.height / 2];
  };
  /**
   * @param {[number, number]} from
   * @param {[number, number][]} by the way of the finger, from where it was put down
   */
  const drag = async ([x, y], by, steps = 10) => {
    await touch('touchStart', [[x, y]]);
    let at = [0, 0];
    for (const [dx, dy] of by) {
      for (let i = 1; i <= steps; i += 1) {
        await touch('touchMove', [
          [x + at[0] + ((dx - at[0]) * i) / steps, y + at[1] + ((dy - at[1]) * i) / steps],
        ]);
        await sleep(12);
      }
      at = [dx, dy];
    }
  };
  const letGo = () => touch('touchEnd', []);
  const noReply = async (why) => {
    await settled();
    await sleep(250);
    assert.equal(await replyBar.count(), 0, why);
  };
  const cancelReply = async () => {
    await replyBar.click();
    await replyBar.waitFor({ state: 'detached', ...PATIENCE });
  };
  /** The reply in the composer is to this message, of this sender. */
  const replyTo = async (text) => {
    await replyBar.waitFor(PATIENCE);
    const bar = replyBar.locator('xpath=..');
    await eventually(async () => (await bar.innerText()).includes(text), PATIENCE);
    await settled();
  };

  await goOnUnverified(page);
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  const listed = (roomId) =>
    page.getByTestId('home-room-list').locator(`[data-room-id="${roomId}"]`);
  const open = async (roomId, text) => {
    await listed(roomId).click(PATIENCE);
    await rowOf(text).waitFor(PATIENCE);
    // The page has slid over the list.
    await eventually(async () => {
      const box = await page.getByTestId('client-content').boundingBox();
      return box?.x === 0;
    }, PATIENCE);
    await sleep(400);
  };
  const THEIRS = 'The ferry leaves at nine';
  const MINE = 'ten minutes early';
  await open(room, MINE);

  // Held past the threshold: the message is aside, alone, with its icon.
  for (const [name, text] of [
    ["another's message", THEIRS],
    ['my own message', MINE],
  ]) {
    const row = rowOf(text);
    await row.evaluate((element) => {
      /** @type {any} */ (element).sameRow = true;
    });
    const top = await scrollTop();
    const heights = () =>
      page
        .getByTestId('timeline')
        .evaluate((timeline) =>
          [...timeline.querySelectorAll('[data-item-id]')].map((element) =>
            Math.round(element.getBoundingClientRect().top)
          )
        );
    const before = await heights();
    const from = await thumbOn(row);
    await drag(from, [[-40, 3]]);
    const part = await moved();
    assert.deepEqual(part, [-30], `${name}: under the finger`);
    assert.equal(await icon.getAttribute('data-armed'), 'false');
    if (captures) await page.screenshot({ path: `${captures}/half-${name.split(' ')[0]}.png` });
    await letGo();
    await noReply(`${name}: a short swipe answered`);

    await drag(from, [[-90, 6]]);
    const far = await moved();
    assert.equal(far.length, 1, 'one message moves');
    assert.ok(far[0] < -56 && far[0] > -80, `it resists past the threshold: ${far[0]}`);
    assert.equal(await icon.getAttribute('data-armed'), 'true');
    // It fades in, within a tenth of a second.
    await eventually(
      () => icon.locator('span').evaluate((element) => getComputedStyle(element).opacity === '1'),
      { timeout: 2_000, every: 20 }
    );
    const look = await icon.locator('span').evaluate((element) => ({
      right: element.getBoundingClientRect().right,
      left: element.getBoundingClientRect().left,
    }));
    const rowBox = await row.boundingBox();
    assert.ok(look.left >= rowBox.x + rowBox.width - 2, 'the icon is beside the message');
    assert.ok(look.right <= page.viewportSize().width, 'the icon is on the screen');
    assert.deepEqual(await heights(), before, 'rows moved up or down');
    assert.equal(await scrollTop(), top, 'the timeline scrolled');
    if (captures) {
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.locator(`html.${scheme}-theme`).waitFor(PATIENCE);
        await sleep(200);
        await page.screenshot({ path: `${captures}/armed-${name.split(' ')[0]}-${scheme}.png` });
      }
    }
    await letGo();
    await replyTo(text);
    assert.equal(
      await row.evaluate((element) => /** @type {any} */ (element).sameRow),
      true,
      'the row was made again'
    );
    await cancelReply();
  }
  console.log('CASE a swipe answers; a short one springs back: pass');

  // The reply is sent to the message that was swiped.
  await drag(await thumbOn(rowOf(THEIRS)), [[-90, 0]]);
  await letGo();
  await replyTo(THEIRS);
  await say(page, 'See you there');
  await eventually(
    async () =>
      (
        await friend.latest(room, 20)
      ).some(
        (event) =>
          event.content?.body === 'See you there' &&
          event.content['m.relates_to']?.['m.in_reply_to']?.event_id === seeded.theirs
      ),
    PATIENCE
  );
  await rowOf('See you there').waitFor(PATIENCE);
  await sleep(500);
  console.log('CASE the reply goes to the swiped message: pass');

  // Brought back, a second finger, and taken away: nothing.
  await drag(await thumbOn(rowOf(MINE)), [
    [-90, 0],
    [-30, 0],
  ]);
  assert.equal(await icon.getAttribute('data-armed'), 'false');
  await letGo();
  await noReply('brought back, it answered');
  const one = await thumbOn(rowOf(MINE));
  await drag(one, [[-90, 0]]);
  await touch('touchStart', [
    [one[0] - 90, one[1]],
    [60, 300],
  ]);
  await settled();
  await touch('touchMove', [
    [one[0] - 140, one[1]],
    [60, 300],
  ]);
  assert.deepEqual(await moved(), [], 'it moved on with two fingers');
  await letGo();
  await noReply('with a second finger, it answered');
  await drag(one, [[-90, 0]]);
  await touch('touchCancel', []);
  await noReply('taken by the system, it answered');
  console.log('CASE back, a second finger and a canceled touch do nothing: pass');

  // Scrolling with a drift to the left. Every position of a row is noted.
  await page.evaluate(() => {
    const noted = [];
    /** @type {any} */ (window).noted = noted;
    /** @type {any} */ (window).noting = new MutationObserver((changes) => {
      for (const { target } of changes) {
        const { transform } = /** @type {HTMLElement} */ (target).style;
        if (transform) noted.push(transform);
      }
    });
    /** @type {any} */ (window).noting.observe(document.querySelector('[data-testid="timeline"]'), {
      attributes: true,
      attributeFilter: ['style'],
      subtree: true,
    });
  });
  const bottom = await scrollTop();
  await drag(await thumbOn(rowOf(THEIRS), 0.9), [[-110, 300]], 20);
  await letGo();
  await eventually(async () => (await scrollTop()) < bottom - 150, PATIENCE);
  await noReply('a scroll answered');
  const noted = await page.evaluate(() => {
    /** @type {any} */ (window).noting.disconnect();
    return /** @type {any} */ (window).noted;
  });
  assert.deepEqual(noted, [], 'a message moved during a scroll');
  await page.getByTestId('timeline').evaluate((timeline) => {
    timeline.scrollTop = timeline.scrollHeight;
  });
  await sleep(400);
  console.log('CASE a scroll that drifts left scrolls: pass');

  // A wide code block scrolls, also once it is at its end.
  const code = rowOf('const route').locator('#code-block-content').locator('xpath=..');
  await code.scrollIntoViewIfNeeded();
  await sleep(300);
  const sideways = () => code.evaluate((element) => element.scrollLeft);
  await drag(await thumbOn(code), [[-150, 2]]);
  await letGo();
  await eventually(async () => (await sideways()) > 60, PATIENCE);
  await noReply('a code block answered');
  await code.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  await sleep(300);
  await drag(await thumbOn(code), [[-150, 2]]);
  assert.deepEqual(await moved(), []);
  await letGo();
  await noReply('a code block at its end answered');
  console.log('CASE a code block scrolls sideways: pass');

  // From a link and from a reaction: answered, and neither is pressed.
  const address = page.url();
  const link = rowOf('harbor.example.org');
  await link.scrollIntoViewIfNeeded();
  await sleep(300);
  await drag(await thumbOn(link.getByRole('link'), 0.6), [[-100, 0]]);
  await letGo();
  await replyTo('harbor.example.org');
  assert.equal(page.url(), address);
  assert.equal(page.context().pages().length, 1, 'the link opened');
  await cancelReply();
  const chip = rowOf('Coffee before').locator('[data-reaction-key="☕"]');
  await chip.waitFor(PATIENCE);
  await drag(await thumbOn(chip, 0.8), [[-38, 0]]);
  await letGo();
  await noReply('a short swipe from a reaction answered');
  assert.equal(await chip.getAttribute('aria-pressed'), 'false', 'the reaction was pressed');
  console.log('CASE links and reactions are not pressed by a swipe: pass');

  // The long press and the double tap are as before.
  const held = await thumbOn(rowOf(THEIRS), 0.5);
  await touch('touchStart', [held]);
  await sleep(800);
  await letGo();
  await page.getByText('Copy Text', { exact: true }).waitFor(PATIENCE);
  await page.goBack();
  await page.getByText('Copy Text', { exact: true }).waitFor({ state: 'detached', ...PATIENCE });
  await sleep(1_200);
  const tapped = await thumbOn(rowOf(MINE), 0.5);
  const tap = async () => {
    await touch('touchStart', [tapped]);
    await sleep(40);
    await letGo();
  };
  await tap();
  await sleep(900);
  assert.equal(await replyBar.count(), 0, 'one tap answered');
  await tap();
  await sleep(80);
  await tap();
  await replyTo(MINE);
  await cancelReply();
  console.log('CASE long press and double tap are as before: pass');

  // The mouse moves nothing.
  const [mouseX, mouseY] = await thumbOn(rowOf(MINE));
  await page.mouse.move(mouseX, mouseY);
  await page.mouse.down();
  await page.mouse.move(mouseX - 100, mouseY, { steps: 8 });
  assert.deepEqual(await moved(), []);
  await page.mouse.up();
  await noReply('the mouse answered');
  console.log('CASE the mouse moves nothing: pass');

  // With reduced motion the message is back at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await drag(await thumbOn(rowOf(MINE)), [[-40, 0]]);
  assert.deepEqual(await moved(), [-30]);
  assert.equal(await icon.count(), 1);
  await letGo();
  assert.deepEqual(await moved(), [], 'it sprang back with reduced motion');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  console.log('CASE reduced motion has no spring: pass');

  // To the right, from a message: back to the list.
  await drag(await thumbOn(rowOf(MINE), 0.3), [[230, 4]]);
  assert.deepEqual(await moved(), []);
  await letGo();
  await eventually(async () => {
    const box = await page.getByTestId('client-content').boundingBox();
    return box && box.x > 200;
  }, PATIENCE);
  assert.equal(await replyBar.count(), 0);
  console.log('CASE a swipe to the right goes back to the list: pass');

  // Where nothing can be written, nothing moves.
  await open(quiet, 'The pier is closed');
  await drag(await thumbOn(rowOf('The pier is closed')), [[-90, 0]]);
  assert.deepEqual(await moved(), []);
  await letGo();
  await noReply('a room without the permission to write answered');
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, room);
  await rowOf(MINE).waitFor(PATIENCE);
  console.log('CASE a message that cannot be answered does not move: pass');

  // In a thread, the reply stays in the thread.
  await page.evaluate(
    ([id, thread]) => {
      window.location.hash = `#/home/${encodeURIComponent(id)}/?thread=${encodeURIComponent(
        thread
      )}`;
    },
    [room, seeded.root]
  );
  await page.getByTestId('thread-header').waitFor(PATIENCE);
  const shed = rowOf('two in the shed');
  await shed.waitFor(PATIENCE);
  await sleep(600);
  await drag(await thumbOn(shed), [[-90, 0]]);
  if (captures) await page.screenshot({ path: `${captures}/thread.png` });
  await letGo();
  await replyTo('two in the shed');
  await say(page, 'I can carry both');
  await eventually(
    async () =>
      (
        await friend.latest(room, 20)
      ).some((event) => {
        const relation = event.content?.['m.relates_to'];
        return (
          event.content?.body === 'I can carry both' &&
          event.sender === me.userId &&
          relation?.rel_type === 'm.thread' &&
          relation.event_id === seeded.root &&
          relation['m.in_reply_to']?.event_id === seeded.inThread
        );
      }),
    PATIENCE
  );
  console.log('CASE in a thread it answers in the thread: pass');

  // The compact layout.
  await page.evaluate((id) => {
    const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
    localStorage.setItem('settings', JSON.stringify({ ...settings, messageLayout: 1 }));
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, room);
  await page.reload();
  await rowOf(MINE).waitFor(PATIENCE);
  await sleep(1_500);
  await drag(await thumbOn(rowOf(MINE)), [[-90, 0]]);
  assert.equal((await moved()).length, 1);
  if (captures) await page.screenshot({ path: `${captures}/compact.png` });
  await letGo();
  await replyTo(MINE);
  console.log('CASE the compact layout: pass');
};

const browser = await launchBackendBrowser('chromium');
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
});
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
let failed = false;
try {
  await run(page);
  assert.deepEqual(errors, [], 'page errors');
  console.log('swipe-reply: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await page.screenshot({ path: 'tmp/swipe-reply-failure.png' }).catch(() => undefined);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
