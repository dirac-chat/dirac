// Sending takes the timeline to the newest messages, with the message just
// sent in view, as in every chat client: from a room opened at its "New
// Messages" line (text, a reply, a file, a sticker, a poll; on a wide window
// and on a phone), from a room scrolled up by hand, from a room opened at
// where reading stopped far back (Jump to Unread), and from a thread scrolled
// up. The room is read once its newest message is in view, as when the user
// scrolls there, and the timeline stays shown on the way. What is not a
// new message moves nothing: an edit, a reaction, a message from someone
// else while the view is scrolled up. It needs what the `app` suite needs;
// see the README.

import assert from 'node:assert/strict';
import { eventually, png, say } from './support/homeserver.mjs';
import { PATIENCE, SETTLE, pause, readAccounts, readPage } from './support/readSuite.mjs';

const { me, friend, markers, room } = await readAccounts();
const origin = await room('Harbor');
await markers(origin.roomId, origin.latest, origin.latest);
const tall = (text) => [text, 'and a line', 'and another', 'and one more'].join('\n');

// A sticker of the user's own.
const buoy = await me.upload(png(64, [40, 90, 160]));
await me.setAccountData('im.ponies.user_emotes', {
  pack: { display_name: 'Dock', usage: ['sticker'] },
  images: {
    buoy: {
      url: buoy,
      body: 'a buoy',
      usage: ['sticker'],
      info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
    },
  },
});

/** A room read to its end, with more than a screen of history. */
const readRoom = async (name, ownAt) => {
  const roomId = await me.createRoom({ name, preset: 'public_chat' });
  await friend.join(roomId);
  let latest = '';
  let own;
  for (let index = 1; index <= 24; index += 1) {
    if (index === ownAt) {
      // eslint-disable-next-line no-await-in-loop
      own = await me.send(roomId, `${name} mine`);
    }
    // eslint-disable-next-line no-await-in-loop
    latest = await friend.send(roomId, tall(`${name} said ${index}`));
  }
  await markers(roomId, latest, latest);
  return { roomId, name, read: latest, latest, own };
};

const atLine = {
  text: await room('Text'),
  reply: await room('Reply'),
  file: await room('File'),
  sticker: await room('Sticker'),
  poll: await room('Poll'),
  phone: await room('Phone'),
};
const far = await room('Far', 'marker not loaded');
const scrolled = await readRoom('Scrolled');
const quiet = await readRoom('Quiet', 14);

// A thread longer than a screen, read.
const threadRoom = await me.createRoom({ name: 'Threaded', preset: 'public_chat' });
await friend.join(threadRoom);
const root = await friend.send(threadRoom, 'Threaded root');
let threadLatest = root;
for (let index = 1; index <= 20; index += 1) {
  // eslint-disable-next-line no-await-in-loop
  threadLatest = await friend.sendEvent(threadRoom, 'm.room.message', {
    msgtype: 'm.text',
    body: tall(`Threaded reply ${index}`),
    'm.relates_to': { rel_type: 'm.thread', event_id: root },
  });
}
await me.post(
  `/rooms/${encodeURIComponent(threadRoom)}/receipt/m.read/${encodeURIComponent(threadLatest)}`,
  {}
);
await markers(threadRoom, root, root);
const threaded = { roomId: threadRoom, name: 'Threaded', latest: root };

const { page, timeline, fullyRead, open, view, check, signIn, finish } = await readPage(me);

const written = (text) => timeline.locator('[data-item-id]').filter({ hasText: text }).last();
/** The row with `text` is in the timeline's view, whole or up to its height. */
const inView = (text) =>
  written(text).evaluate((row) => {
    const scroll = row.closest('[data-testid="timeline"]');
    const box = row.getBoundingClientRect();
    const frame = scroll.getBoundingClientRect();
    return box.bottom > frame.top && box.top < frame.bottom && box.bottom <= frame.bottom + 2;
  });
/** At the newest messages, with `text` in view, and the room read past `read`. */
const atNewest = async (text, target) => {
  await written(text).waitFor(PATIENCE);
  await eventually(async () => (await view()).fromBottom < 4 && inView(text), PATIENCE).catch(
    async () =>
      assert.fail(`the view stayed ${(await view()).fromBottom} pixels above the newest message`)
  );
  if (target) {
    await eventually(async () => (await fullyRead(target)) !== target.read, PATIENCE).catch(() =>
      assert.fail('the room was not read')
    );
  }
};
/** Opens a room that has unread messages at its "New Messages" line. */
const openAtLine = async (target, { fromRead = true } = {}) => {
  // From a room that is read, as a room is opened from the list.
  if (fromRead) await open(origin);
  await open(target);
  let opening = await view();
  if (opening.divider && opening.fromBottom < 4) {
    // A homeserver that gives little history at first: the room opened at
    // its end and placed the line later, above. The user goes up to it.
    console.log(`${target.name}: opened at the end, scrolled up to the line`);
    await timeline.hover();
    await eventually(async () => {
      const top = await timeline.evaluate((scroll) => {
        const line = scroll.querySelector('[data-new-divider]');
        return line ? line.getBoundingClientRect().top - scroll.getBoundingClientRect().top : 0;
      });
      if (top >= 0) return true;
      await page.mouse.wheel(0, Math.max(top, -400));
      return false;
    }, PATIENCE);
    await pause(SETTLE);
    opening = await view();
  }
  assert.ok(
    opening.divider && opening.fromBottom > 100,
    `the room opened at its unread messages: ${JSON.stringify(opening)}`
  );
};
/**
 * Looks at the timeline every frame until `stopFrames`: it never empties,
 * shows a loading state, or is replaced by another element.
 */
const watchFrames = () =>
  page.evaluate(() => {
    const first = document.querySelector('[data-testid="timeline"]');
    const seen = { frames: 0, broken: [] };
    const look = () => {
      const scroll = document.querySelector('[data-testid="timeline"]');
      seen.frames += 1;
      if (scroll !== first) seen.broken.push('replaced');
      else if (!scroll.querySelector('[data-item-id]')) seen.broken.push('empty');
      else if (scroll.hasAttribute('data-timeline-loading')) seen.broken.push('loading');
      if (seen.broken.length === 0) Reflect.set(window, 'sendFrame', requestAnimationFrame(look));
    };
    Reflect.set(window, 'sendFrames', seen);
    look();
  });
const stopFrames = async () => {
  const seen = await page.evaluate(() => {
    cancelAnimationFrame(Reflect.get(window, 'sendFrame'));
    return Reflect.get(window, 'sendFrames');
  });
  assert.deepEqual(seen.broken, [], 'the timeline stayed shown');
  assert.ok(seen.frames > 10, 'the timeline was watched');
};
const scrollTop = () => timeline.evaluate((scroll) => scroll.scrollTop);
const wheelUp = async (pixels) => {
  await timeline.hover();
  await page.mouse.wheel(0, -pixels);
  await page.getByText('Jump to Latest', { exact: true }).waitFor(PATIENCE);
  await pause(SETTLE);
};

try {
  await signIn(origin);

  await check('a message sent at the New Messages line', async () => {
    await openAtLine(atLine.text);
    await watchFrames();
    await say(page, 'Text from the line');
    await atNewest('Text from the line', atLine.text);
    await stopFrames();
  });

  await check('a reply sent at the New Messages line', async () => {
    const target = atLine.reply;
    await openAtLine(target);
    const first = timeline
      .locator('[data-item-id]')
      .filter({ hasText: /Reply unread 1(?!\d)/ })
      .first();
    await first.hover();
    await first.getByRole('button', { name: 'Reply', exact: true }).click(PATIENCE);
    await page.getByRole('button', { name: 'Cancel reply' }).waitFor(PATIENCE);
    await page.keyboard.type('Reply from the line');
    await page.keyboard.press('Enter');
    await atNewest('Reply from the line', target);
  });

  await check('a file sent at the New Messages line', async () => {
    const target = atLine.file;
    await openAtLine(target);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await chooser
    ).setFiles({ name: 'manifest.txt', mimeType: 'text/plain', buffer: Buffer.from('cargo') });
    await page.getByText('manifest.txt').first().waitFor(PATIENCE);
    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.press('Enter');
    await atNewest('manifest.txt', target);
  });

  await check('a sticker sent at the New Messages line', async () => {
    const target = atLine.sticker;
    await openAtLine(target);
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    await page.getByRole('button', { name: 'a buoy emoji', exact: true }).click(PATIENCE);
    // The newest row is the sticker, and it is in view.
    const newest = timeline.locator('[data-item-id]').last();
    await newest.locator('img').first().waitFor(PATIENCE);
    await eventually(async () => (await view()).fromBottom < 4, PATIENCE).catch(async () =>
      assert.fail(`the view stayed ${(await view()).fromBottom} pixels above the sticker`)
    );
    await eventually(async () => (await fullyRead(target)) !== target.read, PATIENCE).catch(() =>
      assert.fail('the room was not read')
    );
  });

  await check('a poll sent at the New Messages line', async () => {
    const target = atLine.poll;
    await openAtLine(target);
    await page.getByRole('button', { name: 'Poll', exact: true }).click();
    await page.getByPlaceholder('Ask a question…').fill('Which pier?');
    await page.getByPlaceholder('Option 1').fill('North');
    await page.getByPlaceholder('Option 2').fill('South');
    await page.getByRole('button', { name: 'Create poll', exact: true }).click();
    await atNewest('Which pier?', target);
  });

  await check('a message sent from a room scrolled up by hand', async () => {
    await open(scrolled);
    assert.ok((await view()).fromBottom < 4, 'the room opened at its end');
    await wheelUp(1500);
    await watchFrames();
    await say(page, 'Scrolled and sent');
    await atNewest('Scrolled and sent');
    await stopFrames();
  });

  await check('a message sent after Jump to Unread far back', async () => {
    await open(origin);
    // Where reading stopped is further back than the room loads when it
    // opens: offered, while the window is not in front (so that the room
    // is not read at its end before the user takes the offer).
    await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(false));
    try {
      await open(far);
      await page.getByText('Jump to Unread', { exact: true }).click(PATIENCE);
      await written('Far read').waitFor(PATIENCE);
    } finally {
      await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(true));
    }
    await pause(SETTLE);
    const opening = await view();
    assert.ok(opening.fromBottom > 100, `the room is at its unread: ${JSON.stringify(opening)}`);
    await say(page, 'Far and sent');
    await atNewest('Far and sent', far);
  });

  await check('a message sent in a thread scrolled up', async () => {
    await open(threaded);
    const chip = timeline.locator(`[data-thread-root="${root}"]`);
    await chip.first().click(PATIENCE);
    await page.getByTestId('thread-header').waitFor(PATIENCE);
    await written('Threaded reply 20').waitFor(PATIENCE);
    await pause(SETTLE);
    await wheelUp(1200);
    await watchFrames();
    await say(page, 'Threaded and sent');
    await atNewest('Threaded and sent');
    await stopFrames();
    await page.getByRole('button', { name: 'Back to the room' }).click();
    await page.getByTestId('thread-header').waitFor({ state: 'detached', ...PATIENCE });
  });

  await check('a message sent at the New Messages line on a phone', async () => {
    const target = atLine.phone;
    try {
      await page.setViewportSize({ width: 390, height: 780 });
      await page.evaluate(() => {
        window.location.hash = '#/home/';
      });
      await timeline.waitFor({ state: 'detached', ...PATIENCE });
      await openAtLine(target, { fromRead: false });
      await say(page, 'Phone from the line');
      await atNewest('Phone from the line', target);
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
      await open(origin);
    }
  });

  await check('an edit, a reaction and a message from someone else move nothing', async () => {
    await open(quiet);
    // Up to the user's own message, by the wheel, until all of it is in view
    // with room for its buttons: pointing at it would scroll it there.
    const wholeInView = () =>
      written('Quiet mine').evaluate((row) => {
        const frame = row.closest('[data-testid="timeline"]').getBoundingClientRect();
        return row.getBoundingClientRect().top - frame.top > 60;
      });
    await timeline.hover();
    await eventually(async () => {
      if (await wholeInView().catch(() => false)) return true;
      await page.mouse.wheel(0, -300);
      return false;
    }, PATIENCE);
    await page.getByText('Jump to Latest', { exact: true }).waitFor(PATIENCE);
    await pause(SETTLE);
    const before = await scrollTop();
    const steady = async (what) => {
      await pause(SETTLE);
      const now = await scrollTop();
      assert.ok(Math.abs(now - before) <= 2, `${what} moved the view from ${before} to ${now}`);
    };

    const mine = timeline.locator(`[data-message-id="${quiet.own}"]`).first();
    await mine.hover();
    await mine.getByRole('button', { name: 'Edit message' }).click(PATIENCE);
    const editor = timeline.locator('[contenteditable="true"]');
    await editor.waitFor(PATIENCE);
    await editor.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Quiet mine, edited');
    await page.keyboard.press('Enter');
    await mine.getByText('(edited)').waitFor(PATIENCE);
    await steady('an edit');

    await friend.sendEvent(quiet.roomId, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: quiet.own, key: '⚓' },
    });
    const chip = mine.locator('[data-reaction-key="⚓"]');
    await chip.waitFor(PATIENCE);
    await chip.click();
    await mine.locator('[data-reaction-key="⚓"][aria-pressed="true"]').waitFor(PATIENCE);
    await steady('a reaction');

    await friend.send(quiet.roomId, 'Quiet from someone else');
    await page.getByText('Jump to Latest', { exact: true }).waitFor(PATIENCE);
    await steady('a message from someone else');
  });
} finally {
  await finish('send-newest');
}
