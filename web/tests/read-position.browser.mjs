// A room the user has read to the end opens at its end. Opened with unread
// messages, scrolled to the bottom, left and opened again: it opens at the
// bottom with no "New Messages" line, and the homeserver's read marker is on
// its newest message; the same after a message comes in while the user is at
// the bottom. Each case is a room in a state found in long-used accounts: the
// receipt at the end but the read marker behind it (another client, a
// notification's Mark as Read), the user's own message last, a reaction as
// the newest event. Rows that grow keep a room at its bottom, unless the user
// moved it up; the "New Messages" line is placed once and goes once read.
// When the page may read a room, and what it does when a read fails, is the
// `read-guards` suite's. It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { eventually } from './support/homeserver.mjs';
import { PATIENCE, SETTLE, pause, readAccounts, readPage } from './support/readSuite.mjs';

const { me, friend, markers, room } = await readAccounts();
const origin = await room('Square');
// Read to the end: the user sits in it while messages come.
const typing = await me.createRoom({ name: 'Typing', preset: 'public_chat' });
await friend.join(typing);
const typingRead = await friend.send(typing, 'Typing read');
await markers(typing, typingRead, typingRead);
const sitting = { roomId: typing, name: 'Typing', latest: typingRead };
// Read to the end as well: Escape is pressed in it while a message comes.
const pendingRoom = await me.createRoom({ name: 'Pending', preset: 'public_chat' });
await friend.join(pendingRoom);
const pendingRead = await friend.send(pendingRoom, 'Pending read');
await markers(pendingRoom, pendingRead, pendingRead);
const pending = { roomId: pendingRoom, name: 'Pending', latest: pendingRead };
// Open at their "New Messages" line, with more unread than a screen holds.
const keyboardRoom = await room('Keyboard');
const holding = await room('Holding');
const escaping = await room('Escaping');
// Unread, but shown to the page as not counted yet (a provisional nothing).
const counting = await room('Counting');
// Offline, one room on a provisional count and one on a settled count.
const uncounted = await room('Uncounted');
const counted = await room('Counted');
// Opened offline on a provisional nothing, while it has unread messages.
const reconnecting = await room('Reconnecting');
await markers(origin.roomId, origin.latest, origin.latest);
const cases = [
  { name: 'plain', target: await room('Plain') },
  { name: 'receipt ahead', target: await room('Ahead', 'receipt ahead') },
  { name: 'own last', target: await room('Reply', 'own last') },
  { name: 'reaction last', target: await room('Thumbs', 'reaction last') },
  { name: 'edit last', target: await room('Edited', 'edit last') },
  { name: 'hidden state last', target: await room('Quiet', 'hidden state last') },
  {
    name: 'receipt ahead, then a message',
    target: await room('Later', 'receipt ahead, then a message'),
  },
  { name: 'own last, then a message', target: await room('Answer', 'own last, then a message') },
  { name: 'marker not loaded', target: await room('Far', 'marker not loaded') },
  { name: 'receipt, no marker', target: await room('Receipted', 'receipt, no marker') },
  { name: 'no marker at all', target: await room('Bare', 'no marker at all') },
  { name: 'marker set while open', target: await room('Late', 'marker set while open') },
  {
    name: 'receipt at the end, marker far back',
    target: await room('Backlog', 'receipt at the end, marker far back'),
  },
  {
    name: 'receipt at the end, marker on a reaction',
    target: await room('Glance', 'receipt at the end, marker on a reaction'),
  },
];

const { page, timeline, fullyRead, readUpTo, open, view, toBottom, check, signIn, finish } =
  await readPage(me);

try {
  // From the first the page hears of the room, its count is not made yet.
  await page
    .context()
    .addInitScript(
      (ids) => ids.forEach((id) => Reflect.get(window, 'readControls').unsettleUnread(id)),
      [counting.roomId, uncounted.roomId, reconnecting.roomId]
    );
  await signIn(origin);

  await check(
    'phone keyboard keeps the newest message in view after scrolling past unread',
    async () => {
      const target = keyboardRoom;
      const phone = { width: 390, height: 780 };
      const keyboard = { ...phone, height: 544 };
      const composer = page.getByTestId('room-composer');
      const editor = composer.locator('[data-editable-name="RoomInput"]');
      const jump = page.getByText('Jump to Latest', { exact: true });
      const newest = timeline.locator('[data-item-id]').last();
      const scrollTop = () => timeline.evaluate((scroll) => scroll.scrollTop);
      try {
        await page.setViewportSize(phone);
        await page.evaluate(() => {
          window.location.hash = '#/home/';
        });
        await timeline.waitFor({ state: 'detached', ...PATIENCE });
        await open(target);
        const opening = await view();
        assert.ok(opening.divider && opening.fromBottom > 100, 'the room opened at unread');
        // The end moves when the viewport grows while the unread line is in view.
        await page.setViewportSize({ ...phone, height: phone.height + 80 });
        await toBottom();
        await editor.click();
        // Android resizes the WebView above the keyboard.
        await page.setViewportSize(keyboard);
        await eventually(async () => {
          const [message, input, viewBox] = await Promise.all([
            newest.boundingBox(),
            composer.boundingBox(),
            timeline.boundingBox(),
          ]);
          return (
            !!message &&
            !!input &&
            !!viewBox &&
            message.y >= viewBox.y &&
            message.y + message.height <= Math.min(input.y, viewBox.y + viewBox.height)
          );
        }, PATIENCE);
        await jump.waitFor({ state: 'hidden', ...PATIENCE });
        await readUpTo(target, target.latest);

        await page.setViewportSize(phone);
        await eventually(async () => (await view()).fromBottom < 2, PATIENCE);
        await timeline.hover();
        await page.mouse.wheel(0, -180);
        await jump.waitFor(PATIENCE);
        await pause(SETTLE);
        const before = await scrollTop();
        await editor.click();
        await page.setViewportSize(keyboard);
        await pause(SETTLE);
        assert.ok(
          Math.abs((await scrollTop()) - before) <= 1,
          'opening the keyboard kept the scroll position'
        );
      } finally {
        await page.setViewportSize({ width: 1280, height: 720 });
        await open(origin);
      }
    }
  );

  await check('a link to the newest message keeps the timeline following', async () => {
    const target = await room('Event link');
    await open(origin);
    await page.evaluate(
      ({ roomId, eventId }) => {
        window.location.hash = `#/home/${encodeURIComponent(roomId)}/${encodeURIComponent(
          eventId
        )}/`;
      },
      { roomId: target.roomId, eventId: target.latest }
    );
    const message = timeline.locator('[data-item-id]').filter({ hasText: target.last });
    await message.waitFor(PATIENCE);
    await page
      .getByText('Jump to Latest', { exact: true })
      .waitFor({ state: 'hidden', ...PATIENCE });
    const next = await friend.send(target.roomId, 'After the latest link');
    await timeline.getByText('After the latest link', { exact: true }).waitFor(PATIENCE);
    await readUpTo(target, next);
    assert.ok((await view()).fromBottom < 2);
  });

  // A link to a message further back than the room's loaded end opens a
  // timeline around that message; scrolled to its end, the live timeline
  // takes its place and follows what comes.
  const openLink = async (target, eventId) => {
    await open(origin);
    await page.evaluate(
      ({ roomId, id }) => {
        window.location.hash = `#/home/${encodeURIComponent(roomId)}/${encodeURIComponent(id)}/`;
      },
      { roomId: target.roomId, id: eventId }
    );
    await timeline
      .locator('[data-item-id]')
      .filter({ hasText: `${target.name} read` })
      .first()
      .waitFor(PATIENCE);
    await page.getByText('Jump to Latest', { exact: true }).waitFor(PATIENCE);
  };
  const latestOffered = () => page.getByText('Jump to Latest', { exact: true }).count();
  await check('a link far back joins the live timeline at its end', async () => {
    const target = await room('Far link', 'marker not loaded');
    await openLink(target, target.read);
    assert.ok(
      !(await timeline.evaluate((scroll) => scroll.hasAttribute('data-timeline-live'))),
      'the link opened the live timeline'
    );
    await timeline.hover();
    await eventually(async () => {
      await page.mouse.wheel(0, 1200);
      return (await latestOffered()) === 0;
    }, PATIENCE).catch(() => assert.fail('the timeline did not join the live one at its end'));
    assert.ok(
      await timeline.evaluate((scroll) => scroll.hasAttribute('data-timeline-live')),
      'not the live timeline'
    );
    const next = await friend.send(target.roomId, 'After the far link');
    await timeline.getByText('After the far link', { exact: true }).waitFor(PATIENCE);
    await readUpTo(target, next);
    assert.ok((await view()).fromBottom < 2, 'not following the live end');
  });

  // A message being edited near that end keeps its editor and what was
  // typed: the live timeline takes over once the edit ends.
  await check('an edit stays open when its timeline reaches the live end', async () => {
    const target = await room('Far edit', 'marker not loaded');
    const mine = 'Far edit mine';
    await me.send(target.roomId, mine);
    await friend.send(target.roomId, 'Far edit after 1\nand a line\nand another');
    await friend.send(target.roomId, 'Far edit after 2\nand a line\nand another');
    await friend.send(target.roomId, 'Far edit after 3\nand a line\nand another');
    await openLink(target, target.read);
    const isLive = () => timeline.evaluate((scroll) => scroll.hasAttribute('data-timeline-live'));
    assert.equal(await isLive(), false, 'the link opened the live timeline');
    const own = timeline.locator('[data-item-id]').filter({ hasText: mine }).last();
    // Down to the own message, short of the end.
    await timeline.hover();
    await eventually(async () => {
      const shown = await own
        .evaluate((row) => {
          const box = row.getBoundingClientRect();
          const frame = row.closest('[data-testid="timeline"]').getBoundingClientRect();
          return box.top >= frame.top && box.bottom <= frame.bottom;
        })
        .catch(() => false);
      // In small steps near the end, not past the message to it.
      const near = (await view()).fromBottom < 600;
      if (!shown) await page.mouse.wheel(0, near ? 60 : 300);
      return shown;
    }, PATIENCE).catch(() => assert.fail('the own message did not come into view'));
    await pause(SETTLE);
    assert.equal(await isLive(), false, 'joined the live timeline before the edit');
    await own.hover();
    await page.getByRole('button', { name: 'Edit message' }).click(PATIENCE);
    const editing = timeline.locator('[data-slate-editor]');
    await editing.waitFor(PATIENCE).catch(() => assert.fail('no edit'));
    await editing.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' corrected');
    // To the very end, where the live timeline takes over, or until the
    // editor goes.
    await timeline.hover();
    await eventually(
      async () => {
        await page.mouse.wheel(0, 1200);
        return (await isLive()) || (await editing.count()) === 0;
      },
      { timeout: 10_000 }
    ).catch(() => undefined);
    await pause(SETTLE);
    assert.ok((await view()).fromBottom < 2, 'the view did not reach the end');
    assert.equal(await editing.count(), 1, 'the edit closed at the live end');
    assert.ok((await editing.innerText()).includes(`${mine} corrected`), 'the typed edit was lost');
    await editing.click();
    await page.keyboard.press('Escape');
    await editing.waitFor({ state: 'detached', ...PATIENCE });
    await eventually(isLive, PATIENCE).catch(() =>
      assert.fail('the timeline did not join the live one once the edit ended')
    );
  });

  // eslint-disable-next-line no-restricted-syntax
  for (const { name, target } of cases) {
    // eslint-disable-next-line no-await-in-loop
    await check(`${name}: scrolled to the bottom, the room reopens there`, async () => {
      await open(target);
      if (name === 'marker set while open') {
        // The read marker comes after the room is placed (another device,
        // a sync that brings it late): it is caught up with, not left
        // waiting for a click.
        await markers(target.roomId, target.read);
        await pause(SETTLE);
      }
      // It opens at its New Messages line, or at its end, with or without
      // Jump to Unread on offer: the user scrolls to the bottom either way.
      const first = await view();
      assert.ok(
        first.divider || first.fromBottom < 40,
        `the room opens at its New Messages line or its end: ${JSON.stringify(first)}`
      );
      await toBottom();
      for (let round = 1; round <= 3; round += 1) {
        // eslint-disable-next-line no-await-in-loop
        await open(origin);
        // eslint-disable-next-line no-await-in-loop
        await open(target);
        // eslint-disable-next-line no-await-in-loop
        const again = await view();
        if (again.fromBottom >= 40 || again.divider || again.offer) {
          // eslint-disable-next-line no-await-in-loop
          const marker = await fullyRead(target);
          const named = Object.entries(target).find(([, value]) => value === marker)?.[0];
          assert.fail(`reopened ${round}: ${JSON.stringify(again)}, marker ${named ?? marker}`);
        }
      }
      const marker = await fullyRead(target);
      assert.ok(
        [target.latest, target.reaction, target.edit, target.hidden].includes(marker),
        `the read marker is on the newest event, not ${
          marker === target.read ? 'where reading stopped' : marker
        }`
      );
    });
    // eslint-disable-next-line no-await-in-loop
    await check(`${name}: a message that comes in at the bottom is read`, async () => {
      await open(target);
      await toBottom();
      const text = `${target.name} while here`;
      const newest = await friend.send(target.roomId, text);
      await timeline.locator('[data-item-id]').filter({ hasText: text }).first().waitFor(PATIENCE);
      await eventually(async () => (await fullyRead(target)) === newest, PATIENCE).catch(async () =>
        assert.fail(`the read marker stays on ${await fullyRead(target)}`)
      );
      await open(origin);
      await open(target);
      const again = await view();
      assert.ok(
        again.fromBottom < 40 && !again.divider && !again.offer,
        `reopened: ${JSON.stringify(again)}`
      );
    });
    // eslint-disable-next-line no-await-in-loop
    await check(`${name}: a message that came in while away is read at the bottom`, async () => {
      await open(origin);
      const text = `${target.name} while away`;
      const newest = await friend.send(target.roomId, text);
      await pause(1000);
      await open(target);
      await toBottom();
      await eventually(async () => (await fullyRead(target)) === newest, PATIENCE).catch(async () =>
        assert.fail(`the read marker stays on ${await fullyRead(target)}`)
      );
      await open(origin);
      await open(target);
      const again = await view();
      assert.ok(
        again.fromBottom < 40 && !again.divider && !again.offer,
        `reopened: ${JSON.stringify(again)}`
      );
    });
  }

  // A room put at its bottom whose rows grow before the scroll that put it
  // there is reported (a link preview, a decrypted message): it stays at its
  // bottom; only the user's own scrolling takes it away.
  await check('rows that grow after the room is placed keep it at the bottom', async () => {
    await open(origin);
    await timeline.evaluate((scroll) => {
      const rows = scroll.querySelectorAll('[data-item-id]');
      const above = /** @type {HTMLElement} */ (rows[rows.length - 2]);
      const grown = /** @type {HTMLElement} */ (rows[rows.length - 1]);
      // As the app puts a room at its bottom: the view moves down to the
      // end, and before that scroll is reported a row below grows.
      above.style.paddingBottom = '300px';
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight;
      grown.style.paddingBottom = '600px';
    });
    await pause(1500);
    const after = await view();
    assert.ok(after.fromBottom < 40, `the room left its bottom: ${JSON.stringify(after)}`);
    await timeline.evaluate((scroll) => {
      const rows = scroll.querySelectorAll('[data-item-id]');
      /** @type {HTMLElement} */ (rows[rows.length - 1]).style.paddingBottom = '';
      /** @type {HTMLElement} */ (rows[rows.length - 2]).style.paddingBottom = '';
    });
  });

  // Moved up a little by the user (to read a line the bottom cuts off), the
  // room stays where they put it when rows below grow: it does not snap back
  // to the bottom.
  await check('a small scroll up stays when rows below grow', async () => {
    await open(origin);
    await toBottom();
    await timeline.hover();
    await page.mouse.wheel(0, -30);
    await pause(1200);
    const up = await view();
    assert.ok(
      up.fromBottom >= 20 && up.fromBottom < 48,
      `not a small scroll: ${JSON.stringify(up)}`
    );
    await timeline.evaluate((scroll) => {
      const rows = scroll.querySelectorAll('[data-item-id]');
      /** @type {HTMLElement} */ (rows[rows.length - 1]).style.paddingBottom = '200px';
    });
    await pause(1500);
    const after = await view();
    try {
      assert.ok(after.fromBottom >= up.fromBottom, `it snapped back: ${JSON.stringify(after)}`);
    } finally {
      await timeline.evaluate((scroll) => {
        const rows = scroll.querySelectorAll('[data-item-id]');
        /** @type {HTMLElement} */ (rows[rows.length - 1]).style.paddingBottom = '';
      });
      // Back at the bottom, following it, for the cases after this one.
      await toBottom();
    }
  });

  await check(
    'rows that grow just after a key pressed in the composer keep it at the bottom',
    async () => {
      await open(origin);
      // A key that moves the caret in the composer does not scroll the
      // timeline: it does not count as the user scrolling away.
      await page.locator('[contenteditable="true"]').first().click();
      await page.keyboard.press('End');
      await timeline.evaluate((scroll) => {
        const rows = scroll.querySelectorAll('[data-item-id]');
        const above = /** @type {HTMLElement} */ (rows[rows.length - 2]);
        const grown = /** @type {HTMLElement} */ (rows[rows.length - 1]);
        // As the app puts a room at its bottom: the view moves down to the
        // end, and before that scroll is reported a row below grows.
        above.style.paddingBottom = '300px';
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = scroll.scrollHeight;
        grown.style.paddingBottom = '600px';
      });
      await pause(1500);
      const after = await view();
      assert.ok(after.fromBottom < 40, `the room left its bottom: ${JSON.stringify(after)}`);
      await timeline.evaluate((scroll) => {
        const rows = scroll.querySelectorAll('[data-item-id]');
        /** @type {HTMLElement} */ (rows[rows.length - 1]).style.paddingBottom = '';
        /** @type {HTMLElement} */ (rows[rows.length - 2]).style.paddingBottom = '';
      });
    }
  );

  // The "New Messages" line is where the room was left: messages that come
  // while the user looks at the room (the composer focused, at the bottom)
  // never get one, not even for a moment before they are read. Those that
  // come while the window is in the background get one, above the first of
  // them, which stays there; read and opened again, the room has none.
  const lines = () =>
    page.evaluate(() => {
      const scroll = document.querySelector('[data-testid="timeline"]');
      const items = [...(scroll?.querySelectorAll('[data-item-id]') ?? [])];
      return [...(scroll?.querySelectorAll('[data-new-divider]') ?? [])].map((line) => {
        const below = items.find(
          // eslint-disable-next-line no-bitwise
          (item) => line.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING
        );
        return (
          (below?.innerText ?? '').match(
            /(?:Typing|Holding|Escaping|Pending|Counting|Reconnecting) (?:live|away|unread|newest)(?: \d+)?/
          )?.[0] ?? ''
        );
      });
    });
  /** Looks at the lines every frame and every 50 ms until `stop`. */
  const watchLines = () =>
    page.evaluate(() => {
      const seen = new Set();
      const look = () => {
        const scroll = document.querySelector('[data-testid="timeline"]');
        const items = [...(scroll?.querySelectorAll('[data-item-id]') ?? [])];
        const found = [...(scroll?.querySelectorAll('[data-new-divider]') ?? [])].map((line) => {
          const below = items.find(
            // eslint-disable-next-line no-bitwise
            (item) => line.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING
          );
          return (
            (below?.innerText ?? '').match(
              /(?:Typing|Holding|Escaping|Pending|Counting|Reconnecting) (?:live|away|unread|newest)(?: \d+)?/
            )?.[0] ?? ''
          );
        });
        seen.add(JSON.stringify(found));
      };
      const timer = setInterval(look, 50);
      let frame = requestAnimationFrame(function each() {
        look();
        frame = requestAnimationFrame(each);
      });
      Reflect.set(window, 'stopLines', () => {
        clearInterval(timer);
        cancelAnimationFrame(frame);
        look();
        return [...seen];
      });
    });
  const stopLines = () => page.evaluate(() => Reflect.get(window, 'stopLines')());
  const showsLine = (text) =>
    timeline.locator('[data-item-id]').filter({ hasText: text }).first().waitFor(PATIENCE);
  const setFocus = (value) =>
    page.evaluate((focused) => Reflect.get(window, 'readControls').setFocus(focused), value);

  await check('no line for messages that come while the user types', async () => {
    await open(sitting);
    assert.deepEqual(await lines(), []);
    await page.locator('[data-editable-name="RoomInput"]').click();
    await watchLines();
    for (let index = 1; index <= 5; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      sitting.latest = await friend.send(typing, `Typing live ${index}`);
      // eslint-disable-next-line no-await-in-loop
      await showsLine(`Typing live ${index}`);
      // eslint-disable-next-line no-await-in-loop
      await pause(1000);
    }
    await pause(SETTLE);
    const typed = await stopLines();
    assert.deepEqual(typed, ['[]'], `a line showed while the user typed: ${typed.join(' ')}`);
    await readUpTo(sitting, sitting.latest);
  });

  await check('a line above the first message that came while away, and only there', async () => {
    await setFocus(false);
    await watchLines();
    for (let index = 1; index <= 3; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      sitting.latest = await friend.send(typing, `Typing away ${index}`);
      // eslint-disable-next-line no-await-in-loop
      await showsLine(`Typing away ${index}`);
      // eslint-disable-next-line no-await-in-loop
      await pause(1000);
    }
    await pause(SETTLE);
    const away = await stopLines();
    assert.deepEqual(await lines(), ['Typing away 1']);
    // Before the first came, no line; then the one above it, never another.
    assert.ok(
      away.every((seen) => seen === '[]' || seen === JSON.stringify(['Typing away 1'])),
      `the line was elsewhere: ${away.join(' ')}`
    );
    await watchLines();
    sitting.latest = await friend.send(typing, 'Typing away 4');
    await showsLine('Typing away 4');
    await pause(SETTLE);
    const fourth = await stopLines();
    assert.deepEqual(fourth, [JSON.stringify(['Typing away 1'])], `seen: ${fourth.join(' ')}`);
    // Back, the room is read; the line stays for this visit, and is gone
    // when the room is opened again.
    await setFocus(true);
    await toBottom();
    await readUpTo(sitting, sitting.latest);
    assert.deepEqual(await lines(), ['Typing away 1']);
    await open(origin);
    await open(sitting);
    assert.deepEqual(await lines(), []);
  });

  // Opened with unread messages, the line is above the first of them. Read
  // to the end, gone past, it goes, and does not come back for a message
  // that comes while the user looks.
  await check('the opening line goes once read and gone past', async () => {
    await open(holding);
    const opening = await lines();
    if (JSON.stringify(opening) !== JSON.stringify(['Holding unread 1'])) {
      const order = await timeline.evaluate((scroll) =>
        [...scroll.querySelectorAll('[data-item-id], [data-new-divider]')].map((node) =>
          node.hasAttribute('data-new-divider')
            ? 'LINE'
            : /** @type {HTMLElement} */ (node).innerText.match(/Holding [a-z]+(?: \d+)?/)?.[0] ??
              '?'
        )
      );
      assert.fail(`opened with ${JSON.stringify(opening)}; rows ${order.join(', ')}`);
    }
    // The view opens at the line or, when the line comes with older
    // messages loaded after the room showed, at the bottom: the user scrolls
    // up to it either way, then reads down to the end.
    await timeline.evaluate((scroll) =>
      scroll.querySelector('[data-new-divider]')?.scrollIntoView({ block: 'center' })
    );
    await pause(1000);
    await watchLines();
    await toBottom();
    await readUpTo(holding, holding.latest);
    await eventually(async () => (await lines()).length === 0, PATIENCE).catch(() =>
      assert.fail('the line stays after the room was read and gone past')
    );
    holding.latest = await friend.send(holding.roomId, 'Holding newest');
    await showsLine('Holding newest');
    await pause(SETTLE);
    await readUpTo(holding, holding.latest);
    const seen = await stopLines();
    // The line showed above the first unread message, then went, once.
    assert.ok(
      seen.every((each) => each === '[]' || each === JSON.stringify(opening)),
      `the line was elsewhere: ${seen.join(' ')}`
    );
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = 0;
    });
    await pause(SETTLE);
    assert.deepEqual(await lines(), []);
    await open(origin);
    await open(holding);
    assert.deepEqual(await lines(), []);
  });

  // Escape marks the room as read: the line goes with it.
  await check('Escape takes the line away', async () => {
    await open(escaping);
    assert.deepEqual(await lines(), ['Escaping unread 1']);
    await timeline.hover();
    await page.keyboard.press('Escape');
    await readUpTo(escaping, escaping.latest);
    await eventually(async () => (await lines()).length === 0, PATIENCE).catch(() =>
      assert.fail('the line stays after Escape')
    );
  });

  // A read on its way takes away only the line there was when the user
  // asked for it: one placed meanwhile, above a message that came while the
  // window was in the background, stays.
  await check('a read on its way leaves a line placed meanwhile', async () => {
    const controls = (method, ...args) =>
      page.evaluate(
        ([name, values]) => Reflect.get(window, 'readControls')[name](...values),
        /** @type {[string, unknown[]]} */ ([method, args])
      );
    await open(pending);
    assert.deepEqual(await lines(), []);
    await controls('holdReads', ['room.markRead']);
    await timeline.hover();
    await page.keyboard.press('Escape');
    await eventually(async () => (await controls('heldReadCount')) === 1, PATIENCE).catch(() =>
      assert.fail('Escape sent no read')
    );
    await setFocus(false);
    pending.latest = await friend.send(pending.roomId, 'Pending away 1');
    await showsLine('Pending away 1');
    await eventually(
      async () => JSON.stringify(await lines()) === JSON.stringify(['Pending away 1']),
      PATIENCE
    ).catch(async () => assert.fail(`no line for the message: ${JSON.stringify(await lines())}`));
    await controls('releaseReads');
    await pause(SETTLE);
    assert.deepEqual(await lines(), ['Pending away 1'], 'the read on its way took the new line');
    await setFocus(true);
  });

  // A room opens on this run's count of it: while the count is not made
  // yet (it says nothing), nothing reads the room, and once the count says
  // unread, the line is above the first unread message.
  await check('a room opens on its count, not on a count still being made', async () => {
    const before = await fullyRead(counting);
    const readsOf = () =>
      page.evaluate(
        (id) =>
          Reflect.get(window, 'readControls')
            .reads()
            .filter(({ roomId }) => roomId === id),
        counting.roomId
      );
    await page.evaluate((id) => {
      window.location.hash = `#/home/${id}`;
    }, counting.roomId);
    await page.getByTestId('room-title').getByText('Counting', { exact: true }).waitFor(PATIENCE);
    // Longer than the room waits before it reads what it shows.
    await pause(1500);
    assert.deepEqual(await readsOf(), [], 'read before its count was made');
    assert.equal(await fullyRead(counting), before);
    await page.evaluate(
      (id) => Reflect.get(window, 'readControls').settleUnread(id),
      counting.roomId
    );
    counting.latest = await friend.send(counting.roomId, 'Counting newest');
    await showsLine('Counting newest');
    // The line is above the first unread message, once the count says
    // unread (and the messages before it are loaded).
    await eventually(
      async () => JSON.stringify(await lines()) === JSON.stringify(['Counting unread 1']),
      PATIENCE
    ).catch(async () => assert.fail(`the line: ${JSON.stringify(await lines())}`));
  });

  // Offline, a room on a provisional count opens as fast as any other: no
  // sync is on its way to count it, so nothing is waited for.
  await check('offline, a room on a provisional count opens at once', async () => {
    // From asking for the room to one of its messages on screen, uncovered.
    const openTime = (target) =>
      page.evaluate(
        ([roomId, text]) =>
          new Promise((resolve) => {
            const started = performance.now();
            window.location.hash = `#/home/${roomId}`;
            const shown = (element) => {
              const box = element.getBoundingClientRect();
              const hit = document.elementFromPoint(
                box.left + box.width / 2,
                box.top + box.height / 2
              );
              return box.height > 0 && !!hit && element.contains(hit);
            };
            const look = () => {
              const scroll = document.querySelector('[data-testid="timeline"]');
              const rows = [...(scroll?.querySelectorAll('[data-item-id]') ?? [])];
              if (
                rows.some(
                  (row) => /** @type {HTMLElement} */ (row).innerText.includes(text) && shown(row)
                )
              ) {
                resolve(performance.now() - started);
              } else if (performance.now() - started > 15000) resolve(15000);
              else requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
          }),
        [target.roomId, `${target.name} unread`]
      );
    await page.context().setOffline(true);
    await pause(1500);
    const times = { uncounted: [], counted: [] };
    try {
      for (let round = 0; round < 3; round += 1) {
        // eslint-disable-next-line no-await-in-loop
        times.uncounted.push(Math.round(await openTime(uncounted)));
        // eslint-disable-next-line no-await-in-loop
        await pause(300);
        // eslint-disable-next-line no-await-in-loop
        times.counted.push(Math.round(await openTime(counted)));
        // eslint-disable-next-line no-await-in-loop
        await pause(300);
      }
    } finally {
      await page.context().setOffline(false);
    }
    const median = (list) => [...list].sort((a, b) => a - b)[1];
    console.log(`offline opens: ${JSON.stringify(times)}`);
    assert.ok(
      median(times.uncounted) <= median(times.counted) + 150,
      `a room on a provisional count waited offline: ${JSON.stringify(times)}`
    );
  });

  // Opened offline on a count still provisional (it says nothing), the room
  // has no line; once back online and counted, it gets the line it owed,
  // above the first unread message it had, and none for a message that
  // came while the user looked.
  await check('a room opened offline gets its line once counted', async () => {
    await page.context().setOffline(true);
    try {
      await pause(1500);
      await page.evaluate((id) => {
        window.location.hash = `#/home/${id}`;
      }, reconnecting.roomId);
      await page
        .getByTestId('room-title')
        .getByText('Reconnecting', { exact: true })
        .waitFor(PATIENCE);
      await showsLine('Reconnecting unread');
      // Longer than a room in front of the user waits for its count: nothing
      // counts it without a connection, and it is not read until then.
      await pause(6000);
      assert.deepEqual(await lines(), [], 'a line on a provisional nothing');
    } finally {
      await page.context().setOffline(false);
    }
    await page.evaluate(
      (id) => Reflect.get(window, 'readControls').settleUnread(id),
      reconnecting.roomId
    );
    reconnecting.latest = await friend.send(reconnecting.roomId, 'Reconnecting newest');
    await showsLine('Reconnecting newest');
    await eventually(
      async () => JSON.stringify(await lines()) === JSON.stringify(['Reconnecting unread 1']),
      PATIENCE
    ).catch(async () => assert.fail(`the line: ${JSON.stringify(await lines())}`));
  });
} finally {
  await finish('read position');
}
