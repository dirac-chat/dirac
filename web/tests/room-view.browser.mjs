// The view of a room as a whole, in the whole app, on the mock backend: which
// keys go to the message box wherever the focus is, what an Escape reads, what
// stands in the box's place, and where the parts of the view stand.
//
// `ROOM_VIEW_PICTURES` names a folder for pictures of its states.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const TRAIL = '!trail:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const ORDER = 'I can order the planks';
const PHONE = { viewport: { width: 390, height: 844 } };
const TOUCH = {
  ...PHONE,
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
};
const oak = { id: '$oak', sender: ADA, text: 'Oak or pine?', threadRoot: '$order' };
const nobodyWrites = {
  ownPowerLevel: 0,
  powerLevels: { users: {}, users_default: 0, events_default: 50 },
};

/** What is written in the box, without what an empty one says. */
const written = (view) =>
  view.composer.evaluate((box) => {
    const copy = /** @type {HTMLElement} */ (box.cloneNode(true));
    copy.querySelectorAll('[data-slate-placeholder]').forEach((one) => one.remove());
    return (copy.textContent ?? '').replace(/[\uFEFF\u200B]/g, '');
  });
const inBox = (view) => view.composer.evaluate((box) => box.contains(document.activeElement));
/** Nothing has the focus. */
const letGo = (view) =>
  view.page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.blur());
const reads = async (view) => (await view.asked('room.markRead')).length;
const pictured = async (view, name) => {
  const folder = process.env.ROOM_VIEW_PICTURES;
  if (folder) await view.page.screenshot({ path: `${folder}/${name}.png` });
};
const header = (view) => view.page.getByTestId('thread-header');
const boxOf = async (locator) => {
  const box = await locator.boundingBox();
  assert.ok(box, 'it has a place');
  return box;
};
/** Marks the parts of the room on the page. */
const mark = (view) =>
  view.page.evaluate(() => {
    const parts = [
      '[data-testid="timeline"]',
      '[data-testid="timeline"] [data-message-id]',
      '[data-testid="room-composer"]',
      '[data-room-composer] [contenteditable]',
    ];
    /** @type {any} */ (window).marked = parts.map((part) => document.querySelector(part));
  });
/** Whether they all are the ones on the page still. */
const areMarked = (view) =>
  view.page.evaluate(() =>
    /** @type {any} */ (window).marked.map((part) => !!part && part.isConnected)
  );
const ALL = [true, true, true, true];
const near = (a, b, what, by = 1) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`);

await mainViewSuite((check) => {
  check('letters pressed anywhere in the room go to the message box', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await letGo(view);
    await view.page.keyboard.type('Hello there');
    await eventually(() => written(view), 'Hello there');
    assert.ok(await inBox(view), 'the box has the focus');
  });

  check('other keys leave the focus where it is', { at }, async (view) => {
    await view.message(PIER).waitFor();
    const others = [
      'ArrowUp',
      'ArrowDown',
      'PageUp',
      'PageDown',
      'Home',
      'End',
      'Space',
      'Shift',
      'Control',
      'Alt',
      'Meta',
      'F2',
    ];
    for (const key of others) {
      await letGo(view);
      await view.page.keyboard.press(key);
      assert.equal(await inBox(view), false, `${key} does not go to the box`);
    }
    await letGo(view);
    await view.page.keyboard.press('Control+b');
    assert.equal(await inBox(view), false, 'nor does a shortcut');
    assert.equal(await written(view), '');
  });

  check('what is open over the room keeps the keys', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.openMenu(PIER);
    await view.page.keyboard.press('q');
    assert.equal(await written(view), '');
    const before = await reads(view);
    await view.page.keyboard.press('Escape');
    await eventually(() => view.over.locator('[role="menu"], button').count(), 0);
    assert.equal(await reads(view), before, 'the Escape closed the menu alone');
    await letGo(view);
    await view.page.keyboard.press('Escape');
    await eventually(() => reads(view), before + 1, 'the next one reads the room');
  });

  check('an Escape before the messages are there reads once they are', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('holdTimelines');
    await view.openRoom('Trail Notes');
    await view.page.locator('[data-timeline-loading], [data-older-placeholders]').first().waitFor();
    const before = await reads(view);
    await letGo(view);
    await view.page.keyboard.press('Escape');
    await view.page.waitForTimeout(300);
    assert.deepEqual(
      (await view.asked('room.markRead')).slice(before),
      [],
      'nothing is read that nobody saw'
    );
    await view.world('releaseTimelines');
    await eventually(() => reads(view), before + 1);
    assert.equal((await view.asked('room.markRead')).at(-1).roomId, TRAIL);
  });

  check('back from a thread leads to its first message, and to the box', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, oak);
    await view.page.locator('[data-thread-id="$order"]').click();
    await header(view).waitFor();
    assert.match(await header(view).innerText(), /Thread\s+Harbor Plans/);
    await pictured(view, 'thread-wide');
    // The room's header, the thread's, the messages and the box, from top to bottom.
    const [title, own, timeline, box] = await Promise.all(
      [view.title, header(view), view.timeline, view.page.getByTestId('room-composer')].map(boxOf)
    );
    assert.ok(title.y + title.height <= own.y, 'the thread is named below the room');
    assert.ok(own.y + own.height <= timeline.y + 1, 'and above its messages');
    near(timeline.y + timeline.height, box.y, 'the box follows the messages');
    await view.button('Back to the room').click();
    await header(view).waitFor({ state: 'detached' });
    await view.sees(view.message(ORDER).first());
    await eventually(() => inBox(view), true, 'the box has the focus');
    assert.match(decodeURIComponent(view.page.url()), /\$order/);
  });

  check(
    'on a phone the box does not take the focus after a thread',
    { at, screen: TOUCH },
    async (view) => {
      await view.message(PIER).waitFor();
      await view.world('push', HARBOR, oak);
      await view.page.evaluate((to) => {
        window.location.hash = to;
      }, `/home/${encodeURIComponent(HARBOR)}/?thread=${encodeURIComponent('$order')}`);
      await header(view).waitFor();
      await pictured(view, 'thread-phone');
      await view.button('Back to the room').tap();
      await header(view).waitFor({ state: 'detached' });
      await view.page.waitForTimeout(300);
      assert.equal(await inBox(view), false, 'the keyboard stays away');
    }
  );

  check('the box has the focus after Back from a thread too', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, oak);
    for (const what of ['nothing', 'the button above it']) {
      await view.page.locator('[data-thread-id="$order"]').click();
      await header(view).waitFor();
      await letGo(view);
      if (what !== 'nothing') await view.button('Back to the room').focus();
      await view.page.goBack();
      await header(view).waitFor({ state: 'detached' });
      await eventually(() => inBox(view), true, `the focus was on ${what}`);
    }
  });

  check(
    'on a phone the board of emoji ends with the window',
    { at, screen: TOUCH },
    async (view) => {
      await view.message(PIER).waitFor();
      const area = view.page.getByTestId('room-composer');
      const box = view.page.locator('[data-room-composer]');
      const ends = async (one) => {
        const { y, height } = await boxOf(one);
        return Math.round(y + height);
      };
      assert.equal(await ends(box), TOUCH.viewport.height - 28, 'the line of readers is below it');
      await view.button('Emoji').tap();
      await eventually(() => ends(box), TOUCH.viewport.height, 'nothing is left below the board');
      assert.equal(await ends(area), TOUCH.viewport.height);
      await view.page.goBack();
      await eventually(() => ends(box), TOUCH.viewport.height - 28, 'the line is back');
    }
  );

  check('one can write before the messages are there', { at: '/home/' }, async (view) => {
    await view.world('holdRoom', HARBOR);
    await view.page.evaluate((to) => {
      window.location.hash = to;
    }, `/home/${encodeURIComponent(HARBOR)}/`);
    await view.composer.waitFor();
    assert.equal(await view.timeline.count(), 0, 'no messages yet');
    await pictured(view, 'opening-wide');
    const waits = await boxOf(view.composer);
    await view.composer.click();
    await view.page.keyboard.type('Early words');
    await view.world('releaseRoom', HARBOR);
    await view.message(PIER).waitFor();
    assert.equal(await written(view), 'Early words');
    assert.ok(await inBox(view), 'the box keeps the focus');
    assert.deepEqual(await boxOf(view.composer), waits, 'and its place');
  });

  check('what is told of the room again leaves everything in place', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.composer.click();
    await view.page.keyboard.type('Half a sentence');
    await mark(view);
    const before = await boxOf(view.timeline);
    const loads = (await view.asked('timeline.paginate')).length;
    await view.world('change', HARBOR, { topic: 'Planks and nails' });
    await view.world('setPowers', HARBOR, { users_default: 0, events_default: 0 });
    await view.world('resendMembers', HARBOR);
    await view.world('interrupt', HARBOR);
    await view.world('resume', HARBOR);
    await view.world('interruptLists');
    await view.world('resendLists');
    await view.page.setViewportSize({ width: 1000, height: 700 });
    await view.page.setViewportSize({ width: 390, height: 700 });
    await view.page.setViewportSize({ width: 1280, height: 800 });
    await view.page.waitForTimeout(500);
    assert.deepEqual(await areMarked(view), ALL, 'the same parts');
    assert.equal(await written(view), 'Half a sentence');
    assert.ok(await inBox(view), 'the box keeps the focus');
    assert.deepEqual(await boxOf(view.timeline), before, 'and all of it its place');
    assert.equal((await view.asked('timeline.paginate')).length, loads, 'nothing loads anew');
  });

  check('a thread takes the same message box, a room keeps its words', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, oak);
    await view.composer.click();
    await view.page.keyboard.type('Half a sentence');
    await mark(view);
    await view.page.locator('[data-thread-id="$order"]').click();
    await header(view).waitFor();
    assert.equal((await areMarked(view)).at(-1), true, 'the thread has the same box');
    assert.equal(await written(view), '', 'with words of its own');
    await view.button('Back to the room').click();
    await header(view).waitFor({ state: 'detached' });
    assert.equal((await areMarked(view)).at(-1), true, 'and so has the room');
    await eventually(() => written(view), 'Half a sentence');
    await view.openRoom('Trail Notes');
    await eventually(() => written(view), '');
    await view.row('Harbor Plans').click();
    await view.message(PIER).waitFor();
    await eventually(() => written(view), 'Half a sentence', 'the words wait in their room');
  });

  for (const { where, start, says, name } of [
    {
      where: 'nobody may write',
      start: { world: [['setPowers', HARBOR, nobodyWrites.powerLevels]] },
      says: 'You do not have permission to post in this room',
      name: 'no-permission',
    },
    {
      where: 'the room was replaced',
      start: { world: [['change', HARBOR, { tombstoned: true }]] },
      says: 'This room has been replaced and is no longer active.',
      name: 'replaced',
    },
  ])
    check(`where ${where}, that stands in the box's place`, { at, ...start }, async (view) => {
      await view.message(PIER).waitFor();
      const words = view.page.getByTestId('room-composer').getByText(says, { exact: true });
      await words.waitFor();
      assert.equal(await view.composer.count(), 0);
      await pictured(view, `${name}-wide`);
      await letGo(view);
      await view.page.keyboard.press('x');
      assert.deepEqual(view.errors, [], 'a letter goes nowhere');
      const before = await reads(view);
      await view.page.keyboard.press('Escape');
      await eventually(() => reads(view), before + 1, 'an Escape still reads');
    });

  for (const [size, screen] of Object.entries({
    wide: { viewport: { width: 1280, height: 800 } },
    phone: PHONE,
  }))
    check(`the parts of the room fill the view, ${size}`, { at, screen }, async (view) => {
      await view.message(PIER).waitFor();
      const { height } = screen.viewport;
      const area = view.page.getByTestId('room-composer');
      const [timeline, below, box] = await Promise.all(
        [view.timeline, area, view.composer].map(boxOf)
      );
      near(timeline.y + timeline.height, below.y, 'no gap above the box');
      near(below.y + below.height, height, 'the view ends with the window');
      near(timeline.x, below.x, 'one left edge');
      near(timeline.width, below.width, 'one width');
      assert.ok(box.x - below.x >= 16, 'the box stands in from the edge');
      await pictured(view, `room-${size}`);
      // Who types lies over the messages: nothing moves for it.
      await view.world('type', HARBOR, [BRAM]);
      await view.page.getByTestId('room-view-typing').waitFor();
      await pictured(view, `typing-${size}`);
      assert.deepEqual(await boxOf(view.timeline), timeline);
      assert.deepEqual(await boxOf(area), below);
    });

  for (const [told, settings] of Object.entries({
    'the faces of readers': {},
    'the place of the readers, who are not shown': { hideActivity: true },
  }))
    check(`below the box is ${told}`, { at, settings }, async (view) => {
      await view.message(PIER).waitFor();
      const area = await boxOf(view.page.getByTestId('room-composer'));
      const box = await boxOf(view.page.locator('[data-room-composer]'));
      near(area.y + area.height - (box.y + box.height), 28, 'the height of that line');
      if (settings.hideActivity)
        assert.equal(await view.button('Show users following the conversation').count(), 0);
    });
});
