// Where a running call is on the screen, in the app's own router and layouts
// (`client-pages.harness.tsx`) with a stand-in for Element Call: its tiles are
// seen and can be pressed whenever the call's room shows the call, and it
// never lies over what belongs above it: the phone's list and its scrim, a
// menu, a sheet, a dialog, a ring. Checked by what is on top at a point and by
// what a press reaches, in a phone's browser, with the user agent and the
// insets of the Android app on a phone and on a tablet, on a desktop, and in a
// window that crosses a phone's width while the call runs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { fingerOn } from './support/touch.mjs';

const browser = await openHarnessBrowser(process.env.CLIENT_PAGES_TEST_BROWSER ?? 'msedge');
const base = process.env.CLIENT_PAGES_TEST_URL ?? 'http://127.0.0.1:8099';
const elementCall = await readFile(new URL('./fixtures/call-frame.html', import.meta.url), 'utf8');
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36';

/** What is on top at a point: `call`, or the element's text or label. */
const onTop = (page, x, y) =>
  page.evaluate(
    ([left, top]) => {
      const element = document.elementFromPoint(left, top);
      if (element?.tagName === 'IFRAME') return 'call';
      return element?.getAttribute('aria-label') ?? element?.textContent?.slice(0, 60) ?? 'nothing';
    },
    [x, y]
  );

/** Runs `check` until it holds, or fails with what it last said. */
const eventually = async (check) => {
  const until = Date.now() + 5_000;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await check();
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
};

/** A grid of points over the window, a few pixels clear of its edges. */
const grid = ({ width, height }) =>
  [0.02, 0.25, 0.5, 0.75, 0.98].flatMap((x) =>
    [0.02, 0.2, 0.4, 0.6, 0.8, 0.98].map((y) => [Math.round(width * x), Math.round(height * y)])
  );

/** Every point of the window that shows the call. */
const callAt = async (page) => {
  const points = grid(page.viewportSize());
  const tops = await Promise.all(points.map(([x, y]) => onTop(page, x, y)));
  return points.filter((_, index) => tops[index] === 'call');
};

const callHidden = (page, why) =>
  eventually(async () => assert.deepEqual(await callAt(page), [], `${why}: no call is seen`));

/** The locator is what is seen, and what a press there reaches. */
const pressable = (page, locator, why) =>
  eventually(async () => {
    const seen = await locator.first().evaluate((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return width > 0 && !!hit && (element === hit || element.contains(hit));
    });
    assert.ok(seen, `${why}: on top where it is`);
  });

/**
 * Waits until nothing slides any more. The call moves with a phone's page, and
 * what is pressed on its way is not what is there as the press ends.
 */
const still = (page) =>
  page.evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const moving = () =>
      document
        .getAnimations()
        .filter((one) => Number.isFinite(one.effect?.getComputedTiming().endTime));
    for (let quiet = 0; quiet < 2; ) {
      // eslint-disable-next-line no-await-in-loop
      await frame();
      if (moving().some(({ playState }) => playState === 'running')) quiet = 0;
      else quiet += 1;
    }
  });

const frameOf = (page) =>
  page.frames().find((frame) => frame.url().includes('/element-call/index.html'));

/**
 * The call fills the call view: from under the room's header, over the page's
 * whole width, down to the controls, and a press on it reaches Element Call.
 */
const callSeen = async (page, { why, tap = false }) => {
  await eventually(async () => {
    const view = await page.evaluate(() => {
      const box = (element) => element?.getBoundingClientRect().toJSON();
      const end = [...document.querySelectorAll('button')].find(
        (button) => button.textContent === 'End' && button.offsetHeight > 0
      );
      return {
        header: box(document.querySelector('[data-testid="room-title"]')?.closest('header')),
        controls: box(end),
        frame: box(document.querySelector('[data-call-embed-container]')),
      };
    });
    const { header, controls, frame } = view;
    assert.ok(header && controls && frame, `${why}: the call view is there`);
    assert.ok(Math.abs(frame.left - header.left) <= 1, `${why}: from the page's left edge`);
    // Only a desktop has the members, or the chat, beside the call.
    const beside = header.right - frame.right;
    const allowed = page.viewportSize().width > 1124 ? header.width / 2 : 1;
    assert.ok(beside >= -1 && beside <= allowed, `${why}: to its right edge`);
    assert.ok(Math.abs(frame.top - header.bottom) <= 1, `${why}: right under the header`);
    assert.ok(frame.bottom <= controls.top, `${why}: above the controls`);
    assert.ok(frame.height > 100, `${why}: with room for the tiles`);
    const points = [0.05, 0.5, 0.95].flatMap((x) =>
      [0.05, 0.3, 0.7, 0.95].map((y) => [
        frame.left + frame.width * x,
        frame.top + frame.height * y,
      ])
    );
    const tops = await Promise.all(points.map(([x, y]) => onTop(page, x, y)));
    assert.deepEqual([...new Set(tops)], ['call'], `${why}: the tiles are on top`);
  });
  await still(page);
  const frame = frameOf(page);
  const before = await frame.evaluate(() => window.presses);
  const box = await page.locator('[data-call-embed-container]').boundingBox();
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 3];
  if (tap) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  await eventually(async () =>
    assert.equal(await frame.evaluate(() => window.presses), before + 1, `${why}: a press reaches`)
  );
  await pressable(page, page.getByRole('button', { name: 'End', exact: true }), `${why}: End`);
};

/** A page of the app, at an address of it. */
const open = async ({ width, height = 844, touch = false, userAgent = '', query = '' }) => {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: touch,
    ...(userAgent ? { userAgent } : {}),
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/public/element-call/index.html**', (route) =>
    route.fulfill({ contentType: 'text/html', body: elementCall })
  );
  await page.goto(`${base}/tests/client-pages.html${query}#/home/!voice:example.org/`);
  return {
    page,
    done: async () => {
      assert.deepEqual(errors, []);
      assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
      await context.close();
    },
  };
};
const join = (page) => page.getByRole('button', { name: 'Join', exact: true }).click();
const loadedAt = (page) => frameOf(page).evaluate(() => window.loadedAt);

/** What opens over a call stays over it, and the call is back once it closes. */
const checkOver = async (page, view) => {
  const { name, tap, android } = view;
  const seen = (why) => callSeen(page, { why: `${name}, ${why}`, tap });

  // The room's menu, then what it opens: a dialog with a field.
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  const invite = page
    .getByRole('menuitem', { name: 'Invite' })
    .or(page.getByRole('button', { name: 'Invite', exact: true }));
  await pressable(page, invite, `${name}, the room's menu`);
  await invite.first().click();
  const field = page.locator('#portalContainer input, [role="dialog"] input').first();
  await pressable(page, field, `${name}, the dialog's field`);
  if (tap) {
    // The on-screen keyboard takes the lower part of the window.
    const size = page.viewportSize();
    await field.focus();
    await page.setViewportSize({ width: size.width, height: 480 });
    await pressable(page, field, `${name}, the field over the keyboard`);
    await page.setViewportSize(size);
  }
  await page.keyboard.press('Escape');
  await field.waitFor({ state: 'detached' });
  await seen('after the dialog');

  // The members: a page of their own on a phone, a drawer on a tablet.
  if (page.viewportSize().width <= 1124) {
    const button = page.getByRole('button', { name: 'Members', exact: true });
    if ((await button.count()) > 0) await button.click();
    else {
      await page.getByRole('button', { name: 'More options', exact: true }).click();
      await page.getByTestId('room-menu-members').click();
    }
    const closeMembers = page.getByRole('button', { name: 'Close members', exact: true });
    await pressable(page, closeMembers, `${name}, the members' close button`);
    await pressable(page, page.getByText('Friend', { exact: true }), `${name}, a member`);
    await closeMembers.click();
    await closeMembers.waitFor({ state: 'detached' });
    await seen('after the members');
  }

  // The call's own menu opens upward, over the tiles.
  await page.getByRole('button', { name: 'Call options', exact: true }).click();
  const spotlight = page.getByRole('button', { name: 'Spotlight View', exact: true });
  await pressable(page, spotlight, `${name}, the call's menu`);
  await page.keyboard.press('Escape');
  await spotlight.waitFor({ state: 'detached' });
  await seen("after the call's menu");

  // Someone else rings: the card lies over the call, in any layout.
  await page.evaluate(() => window.clientPages.ring(true));
  const decline = page.getByRole('button', { name: 'Decline', exact: true });
  await pressable(page, decline, `${name}, a ring`);
  await page.evaluate(() => window.clientPages.ring(false));
  await decline.waitFor({ state: 'detached' });

  if (android) {
    // A window that is only shorter: the tiles make room, nothing overlaps.
    const size = page.viewportSize();
    await page.setViewportSize({ width: size.width, height: 480 });
    await seen('over the keyboard');
    await page.setViewportSize(size);
  }
  await seen('after a ring');
};

/** The chat of the call: beside it on a desktop, below it on a tablet, instead of it elsewhere. */
const checkChat = async (page, { name, tap, beside, below }) => {
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const message = page.getByText('Welcome to Voice Deck', { exact: true });
  await pressable(page, message, `${name}, the chat`);
  await pressable(page, page.locator('[data-slate-editor]'), `${name}, the chat's composer`);
  if (beside || below) await callSeen(page, { why: `${name}, beside or above the chat`, tap });
  else await callHidden(page, `${name}, with the chat open`);
  await page.getByRole('button', { name: 'Close chat', exact: true }).click();
  await callSeen(page, { why: `${name}, after the chat`, tap });
};

/**
 * The pinned messages of the call's room: beside the call on a desktop, over
 * it elsewhere, and in the place of the chat where that is open. The call
 * goes on all along.
 */
const checkPins = async (page, { name, tap, beside, below }) => {
  const why = (what) => `${name}, ${what}`;
  const started = await loadedAt(page);
  const list = page.getByRole('complementary', { name: 'Pinned Messages' });
  const pinned = list.getByText('Welcome to Voice Deck', { exact: true });
  const message = page.getByTestId('timeline').getByText('Welcome to Voice Deck', { exact: true });
  // Beside the chat the header is narrow, and has the pins in its menu, as a phone's.
  const openList = async ({ chat = false } = {}) => {
    if (beside && !chat) {
      await page.getByRole('button', { name: 'Pinned messages, 1', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'More options', exact: true }).first().click();
      await page.getByTestId('room-menu-pinned').click();
    }
    await pressable(page, pinned, why('a pinned message'));
  };
  const closeList = async () => {
    await list.getByRole('button', { name: beside ? 'Close' : 'Back', exact: true }).click();
    await list.waitFor({ state: 'detached' });
  };
  const callBeside = (what) =>
    beside ? callSeen(page, { why: why(what), tap }) : callHidden(page, why(what));

  // Without the chat.
  await openList();
  await callBeside('with the pinned messages open');
  await closeList();
  await callSeen(page, { why: why('after the pinned messages'), tap });
  assert.equal(await message.count(), 0, why('the chat stays closed'));

  // One opened shows in the chat, and Back leads to the list.
  await openList();
  await pinned.click();
  await pressable(page, message, why('the message in the chat'));
  if (below) await callSeen(page, { why: why('above the message'), tap });
  else await callBeside('with the message open');
  assert.equal(await list.isVisible(), false, why('the list made room'));
  await page.goBack();
  await pressable(page, pinned, why('the list after Back'));
  await callBeside('with the list there again');

  // With the chat: it is there again when the list closes. Elsewhere than on
  // a desktop the chat has no way to the list.
  await closeList();
  await pressable(page, message, why('the chat after the list'));
  if (beside) {
    await openList({ chat: true });
    await callBeside('with the list in the place of the chat');
    assert.equal(await message.isVisible(), false, why('the list has its place'));
    await closeList();
  }
  await pressable(page, page.locator('[data-slate-editor]'), why('the message box again'));
  await page.getByRole('button', { name: 'Close chat', exact: true }).click();
  await callSeen(page, { why: why('without the chat again'), tap });
  assert.equal(await loadedAt(page), started, why('it is the same call all along'));
};

/** Another room during the call, and the ways back to the call. */
const checkAway = async (page, { name, tap, phone, android }) => {
  const why = (what) => `${name}, ${what}`;
  const started = await loadedAt(page);
  const lounge = page.getByRole('link', { name: 'Lounge' }).first();
  const callBar = page.getByRole('button', { name: 'Voice Deck' });
  if (phone) await page.getByRole('button', { name: 'Back', exact: true }).click();
  await pressable(page, lounge, why('the list'));
  await lounge.click();
  await pressable(page, page.getByText('Welcome to Lounge', { exact: true }), why('another room'));
  await callHidden(page, why('in another room'));

  // The call bar.
  await pressable(page, callBar, why('the call bar'));
  await callBar.click();
  await callSeen(page, { why: why('from the call bar'), tap });

  // Back to the other room, and forward to the call.
  if (android) assert.equal(await page.evaluate(() => window.clientPages.systemBack()), true);
  else await page.goBack();
  await pressable(page, page.getByText('Welcome to Lounge', { exact: true }), why('Back'));
  await callHidden(page, why('after Back'));
  await page.goForward();
  await callSeen(page, { why: why('after Forward'), tap });

  // From the list.
  await page.evaluate(() => {
    window.location.hash = '/home/';
  });
  await pressable(page, lounge, why('Home'));
  await callHidden(page, why('in Home'));
  await still(page);
  await page.getByRole('link', { name: 'Voice Deck' }).first().click();
  await callSeen(page, { why: why('from the list'), tap });
  assert.equal(await loadedAt(page), started, why('it is the same call all along'));
};

/** The phone's list slides out from under the page, with the call on it. */
const checkPhoneLayers = async (page, { name }) => {
  const why = (what) => `${name}, ${what}`;
  const { width } = page.viewportSize();
  const callBox = () => page.locator('[data-call-embed-container]').boundingBox();
  const lounge = page.getByRole('link', { name: 'Lounge' }).first();
  const scrim = page.getByRole('button', { name: 'Close navigation', exact: true });

  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await pressable(page, lounge, why('the list beside the call'));
  await callHidden(page, why('with the list open'));
  await eventually(async () => {
    assert.equal(await onTop(page, width - 20, 300), 'Close navigation', why('the strip'));
    const box = await callBox();
    assert.ok(Math.abs(box.x - (width - 56)) <= 1, why('the call slid aside with its page'));
  });
  await page.touchscreen.tap(width - 20, 300);
  await callSeen(page, { why: why('after the strip was tapped'), tap: true });
  assert.equal(await scrim.isDisabled(), true);

  // A swipe that starts on the header: the call follows the finger, and the
  // list it uncovers is on top.
  const title = await page.getByTestId('room-title').boundingBox();
  const finger = await fingerOn(page);
  const touch = (type, x) => finger(type, ...(x ? [[x, title.y + title.height / 2]] : []));
  // The panel takes no swipe while it still slides.
  await page.waitForTimeout(350);
  await touch('touchStart', 90);
  for (const x of [110, 150, 200, 250]) {
    // eslint-disable-next-line no-await-in-loop
    await touch('touchMove', x);
  }
  await eventually(async () => {
    const box = await callBox();
    assert.ok(Math.abs(box.x - 160) <= 1, why('the call follows the swipe'));
    assert.notEqual(await onTop(page, 100, 300), 'call', why('the list the swipe uncovered'));
  });
  await touch('touchMove', 90);
  await touch('touchEnd');
  await callSeen(page, { why: why('after a swipe taken back'), tap: true });
};

const VIEWS = [
  { name: 'phone', width: 390, touch: true, tap: true, phone: true },
  {
    name: 'Android phone',
    width: 390,
    touch: true,
    tap: true,
    phone: true,
    android: true,
    userAgent: ANDROID,
  },
  {
    name: 'Android tablet',
    width: 820,
    height: 1180,
    touch: true,
    tap: true,
    android: true,
    below: true,
    userAgent: ANDROID.replace('Pixel 9', 'Pixel Tablet').replace(' Mobile', ''),
  },
  { name: 'narrow desktop window', width: 390 },
  { name: 'tablet window', width: 820, below: true },
  { name: 'desktop', width: 1280, beside: true },
];

const checkView = async (view) => {
  const { page, done } = await open(view);
  await join(page);
  await callSeen(page, { why: `${view.name}, joined from the room`, tap: view.tap });
  await checkOver(page, view);
  await checkChat(page, view);
  await checkPins(page, view);
  await checkAway(page, { ...view, phone: view.width < 750 });
  if (view.phone) await checkPhoneLayers(page, view);
  // Ended, the way in to the call is there again.
  await page.getByRole('button', { name: 'End', exact: true }).first().click();
  await pressable(page, page.getByRole('button', { name: 'Join', exact: true }), view.name);
  await callHidden(page, `${view.name}, after End`);
  await done();
};

/** A window that crosses a phone's width while the call runs keeps the call. */
const checkResize = async () => {
  const { page, done } = await open({ width: 1280 });
  await join(page);
  await callSeen(page, { why: 'before the window changes' });
  const started = await loadedAt(page);
  for (const [width, height] of [
    [390, 844],
    [844, 390],
    [390, 844],
    [820, 844],
    [1280, 844],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize({ width, height });
    // eslint-disable-next-line no-await-in-loop
    await callSeen(page, { why: `the window at ${width} x ${height}` });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await loadedAt(page), started, `the call goes on at ${width} x ${height}`);
  }
  // Made wide while the phone's list was open, the page is in its place, and
  // the panel is where the address puts it once the window is narrow again.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await callHidden(page, 'the list open in the narrow window');
  await page.setViewportSize({ width: 1280, height: 844 });
  await callSeen(page, { why: 'made wide with the list open' });
  await page.setViewportSize({ width: 390, height: 844 });
  await callSeen(page, { why: 'and narrow again' });
  assert.equal(await loadedAt(page), started, 'the call went on');
  await done();
};

/**
 * From a tablet's width to a phone's and back: the call's frame and the list
 * are the same elements all along, never taken out of the document, so that
 * neither starts over.
 */
const checkCrossing = async () => {
  const { page, done } = await open({ width: 1000 });
  await join(page);
  await callSeen(page, { why: 'the call at 1000' });
  const started = await loadedAt(page);
  const watch = await page.evaluateHandle(() => {
    const frame = document.querySelector('[data-call-embed-container] iframe');
    const list = document.querySelector('a[href*="lounge"]');
    let taken = 0;
    new MutationObserver((changes) => {
      changes.forEach(({ removedNodes }) =>
        removedNodes.forEach((node) => {
          if (node.contains(frame) || node.contains(list)) taken += 1;
        })
      );
    }).observe(document.body, { childList: true, subtree: true });
    return () => ({ taken, frame: frame.isConnected, list: list.isConnected });
  });
  for (const width of [600, 1000]) {
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize({ width, height: 844 });
    // eslint-disable-next-line no-await-in-loop
    await callSeen(page, { why: `the call at ${width}` });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await loadedAt(page), started, `the call goes on at ${width}`);
    assert.deepEqual(
      // eslint-disable-next-line no-await-in-loop
      await watch.evaluate((seen) => seen()),
      { taken: 0, frame: true, list: true },
      `the call's frame and the list stay in the document at ${width}`
    );
  }
  await done();
};

/** A banner across the top moves the page down, and the call with it. */
const checkBanner = async (view) => {
  const { page, done } = await open({ ...view, query: '?banner' });
  await join(page);
  await callSeen(page, { why: `${view.name}, under a banner`, tap: view.tap });
  await done();
};

try {
  await Promise.all([...VIEWS.map(checkView), checkResize(), checkCrossing()]);
  await Promise.all(
    VIEWS.filter(({ name }) => /^(phone|Android|desktop)/.test(name)).map(checkBanner)
  );
  console.log('The call is seen in its room, and under all that belongs over it.');
} finally {
  await browser.close();
}
