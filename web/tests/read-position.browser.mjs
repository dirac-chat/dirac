// A room the user has read to the end opens at its end. Opened with unread
// messages, scrolled to the bottom, left and opened again: it opens at the
// bottom with no "New Messages" line, and the homeserver's read marker is on
// its newest message; the same after a message comes in while the user is at
// the bottom. Each case is a room in a state found in long-used accounts: the
// receipt at the end but the read marker behind it (another client, a
// notification's Mark as Read), the user's own message last, a reaction as
// the newest event. Every case runs and is reported; the suite fails if any
// does. It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { installReadControls } from './support/readControls.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
// Longer than the timeline waits before it reads and decides on Jump to Unread.
const SETTLE = 2500;
const UNREAD = 12;
const FAR = 70;
const FARTHER = 150;
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const tall = (text) => [text, 'and a line', 'and another', 'and one more'].join('\n');
const markers = (roomId, fullyRead, read) =>
  me.post(`/rooms/${encodeURIComponent(roomId)}/read_markers`, {
    'm.fully_read': fullyRead,
    ...(read ? { 'm.read': read } : {}),
  });

/**
 * A room read up to a message, with `UNREAD` messages after it: more than a
 * screen, so that it opens at the first of them. `shape` changes what comes
 * last or what the receipt says.
 */
const room = async (name, shape) => {
  const roomId = await me.createRoom({ name, preset: 'public_chat' });
  await friend.join(roomId);
  const read = await friend.send(roomId, `${name} read`);
  // An event the timeline does not show, right after where reading stopped.
  const reaction =
    shape === 'receipt at the end, marker on a reaction'
      ? await friend.sendEvent(roomId, 'm.reaction', {
          'm.relates_to': { rel_type: 'm.annotation', event_id: read, key: '👀' },
        })
      : undefined;
  let latest = read;
  // Further back than a room loads when it opens: its read marker is not
  // among what the room holds then.
  const farBack = shape?.startsWith('receipt at the end');
  let farMarker;
  let count = UNREAD;
  if (shape === 'marker not loaded') count = FAR;
  if (farBack) count = FARTHER;
  for (let index = 1; index <= count; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    latest = await friend.send(roomId, tall(`${name} unread ${index}`));
  }
  if (shape === 'receipt, no marker') {
    // Another client sent a receipt and never a read marker.
    await me.post(
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(read)}`,
      {}
    );
  } else if (farBack) {
    // The maintainer's rooms: read to the end by the receipt (the count is
    // nothing), the read marker far older than what a room loads, on a
    // message or on an event the timeline does not show.
    farMarker = reaction ?? read;
    await markers(roomId, farMarker);
    await me.post(
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(latest)}`,
      {}
    );
  } else if (shape !== 'no marker at all' && shape !== 'marker set while open') {
    await markers(roomId, read, read);
  }
  const target = {
    roomId,
    name,
    read,
    latest,
    last: `${name} unread ${count}`,
    farMarker,
  };
  if (shape === 'receipt ahead') {
    // Another client sent the receipt only: the room counts as read, the
    // read marker is where it was.
    await me.post(
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(latest)}`,
      {}
    );
  }
  if (shape === 'own last' || shape === 'own last, then a message') {
    target.latest = await me.send(roomId, `${name} my reply`);
    target.last = `${name} my reply`;
  }
  if (shape === 'receipt ahead, then a message' || shape === 'own last, then a message') {
    if (shape.startsWith('receipt ahead')) {
      await me.post(
        `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(latest)}`,
        {}
      );
    }
    target.latest = await friend.send(roomId, `${name} newest`);
    target.last = `${name} newest`;
  }
  if (shape === 'edit last') {
    target.edit = await friend.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.text',
      body: '* edited',
      'm.new_content': { msgtype: 'm.text', body: tall(`${name} unread ${UNREAD} edited`) },
      'm.relates_to': { rel_type: 'm.replace', event_id: latest },
    });
  }
  if (shape === 'hidden state last') {
    target.hidden = (await me.setState(roomId, 'org.example.hidden', '', { kept: true })).event_id;
  }
  if (shape === 'reaction last') {
    target.reaction = await friend.sendEvent(roomId, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: latest, key: '👍' },
    });
  }
  return target;
};

const origin = await room('Square');
// Rooms read to their end, for what comes in while they are open.
const covered = await room('Covered');
await markers(covered.roomId, covered.latest, covered.latest);
const escaped = await room('Escaped');
const refused = await room('Refused', 'marker not loaded');
const suggested = await room('Suggested');
await me.send(suggested.roomId, 'Suggested mine');
const offered = await room('Offered', 'marker not loaded');
const overlap = await room('Overlap');
await markers(overlap.roomId, overlap.latest, overlap.latest);
const leftRoom = await room('Left');
await markers(leftRoom.roomId, leftRoom.latest, leftRoom.latest);
const threaded = await room('Threaded');
await markers(threaded.roomId, threaded.latest, threaded.latest);
const threadReply = await friend.sendEvent(threaded.roomId, 'm.room.message', {
  msgtype: 'm.text',
  body: 'Threaded reply',
  'm.relates_to': { rel_type: 'm.thread', event_id: threaded.latest },
});
const sliver = await room('Sliver');
// Read to the end: the user sits in it while messages come.
const typing = await me.createRoom({ name: 'Typing', preset: 'public_chat' });
await friend.join(typing);
const typingRead = await friend.send(typing, 'Typing read');
await markers(typing, typingRead, typingRead);
const sitting = { roomId: typing, name: 'Typing', latest: typingRead };
// Open at their "New Messages" line, with more unread than a screen holds.
const holding = await room('Holding');
const escaping = await room('Escaping');
await markers(sliver.roomId, sliver.latest, sliver.latest);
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

const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.route('**/config.json', (route) =>
  route.fulfill({
    json: {
      defaultHomeserver: 0,
      homeserverList: [homeserver],
      allowCustomHomeservers: false,
      hashRouter: { enabled: true, basename: '/' },
    },
  })
);
await context.addInitScript(installReadControls);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const timeline = page.getByTestId('timeline');
const fullyRead = async ({ roomId }) =>
  (
    await me
      .get(
        `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
          roomId
        )}/account_data/m.fully_read`
      )
      .catch(() => undefined)
  )?.event_id;
const readUpTo = (target, eventId) =>
  eventually(async () => (await fullyRead(target)) === eventId, PATIENCE).catch(async () =>
    assert.fail(`the read marker stays on ${await fullyRead(target)}, not ${eventId}`)
  );
let lastRoom = '';
const open = async (target) => {
  lastRoom = target.roomId;
  // The room list renders only the rooms near what it shows: a room scrolled
  // out of it is opened by its address, as its entry's link does.
  const entry = page.locator(`[data-room-id="${target.roomId}"]`).first();
  if ((await entry.count()) > 0) await entry.click(PATIENCE);
  else {
    await page.evaluate((id) => {
      window.location.hash = `#/home/${id}`;
    }, target.roomId);
  }
  await page.getByTestId('room-title').getByText(target.name, { exact: true }).waitFor(PATIENCE);
  await timeline.locator('[data-item-id]').first().waitFor(PATIENCE);
  await pause(SETTLE);
};
/** Where the open room's view is: at its end or not, and the line shown. */
const view = () =>
  timeline.evaluate((scroll) => ({
    fromBottom: Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight),
    divider: !!scroll.querySelector('[data-new-divider]'),
    offer: document.body.innerText.includes('Jump to Unread'),
  }));
const toBottom = async () => {
  // As the user does: the wheel, down to the end.
  await timeline.hover();
  for (let turn = 0; turn < 40; turn += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.mouse.wheel(0, 1200);
    // eslint-disable-next-line no-await-in-loop
    if ((await view()).fromBottom < 4) break;
  }
  await pause(SETTLE);
};

const results = [];
const check = async (name, body) => {
  try {
    await body();
    results.push(`PASS ${name}`);
  } catch (error) {
    // What the page asked for, to tell a read never sent from one refused.
    const reads = await page
      .evaluate(() => Reflect.get(window, 'readControls').reads())
      .catch(() => []);
    const unread = await page
      .evaluate((id) => Reflect.get(window, 'readControls').unreadOf(id), lastRoom)
      .catch(() => undefined);
    results.push(
      `FAIL ${name}: ${String(error?.message ?? error).split('\n')[0]} (reads: ${JSON.stringify(
        reads.filter(({ roomId }) => roomId === lastRoom).slice(-4)
      )}, unread: ${JSON.stringify(unread)})`
    );
  } finally {
    // A dialog a failed case left open goes, so that the next case runs.
    const overlay = await page
      .evaluate(() => (document.getElementById('portalContainer')?.children.length ?? 0) > 0)
      .catch(() => false);
    if (overlay) await page.mouse.click(4, 4).catch(() => undefined);
    await page
      .evaluate(() => Reflect.get(window, 'readControls').releaseReads())
      .catch(() => undefined);
  }
};

try {
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${origin.roomId}"]`).first().waitFor(PATIENCE);
  await open(origin);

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

  // A message that comes in under a dialog is drawn behind it, not seen: the
  // room stays unread until the dialog closes.
  await check('a message under a dialog is read once the dialog closes', async () => {
    await open(covered);
    await toBottom();
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const over = () =>
      timeline.evaluate((scroll) => {
        const box = scroll.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.bottom - 20);
        return !!hit && !scroll.contains(hit);
      });
    await eventually(over, PATIENCE);
    const text = `${covered.name} under the dialog`;
    const under = await friend.send(covered.roomId, text);
    await timeline
      .locator('[data-item-id]')
      .filter({ hasText: text })
      .first()
      .waitFor({ state: 'attached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await fullyRead(covered), covered.latest, 'read under the dialog');
    // Closed with a click outside it.
    await page.mouse.click(4, 4);
    await eventually(async () => !(await over()), PATIENCE);
    await eventually(async () => (await fullyRead(covered)) === under, PATIENCE).catch(() =>
      assert.fail('not read once the dialog closed')
    );
  });

  // Scrolled up, a new message that shows only its first line at the bottom
  // of the view is not seen: read once the user scrolls to it.
  await check('a message only partly in view is read once scrolled to', async () => {
    await open(sliver);
    await toBottom();
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 300;
    });
    await pause(1000);
    const text = `${sliver.name} below`;
    const below = await friend.send(sliver.roomId, [text, ...Array(10).fill('more')].join('\n'));
    const row = timeline.locator('[data-item-id]').filter({ hasText: text }).first();
    await row.waitFor({ state: 'attached', ...PATIENCE });
    await timeline.evaluate((scroll, wanted) => {
      const element = Array.from(scroll.querySelectorAll('[data-item-id]')).find((candidate) =>
        candidate.textContent?.includes(wanted)
      );
      if (!element) throw new Error('no row');
      const box = scroll.getBoundingClientRect();
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop += element.getBoundingClientRect().top - (box.bottom - 24);
    }, text);
    await pause(SETTLE);
    assert.equal(await fullyRead(sliver), sliver.latest, 'read from a sliver');
    await toBottom();
    await eventually(async () => (await fullyRead(sliver)) === below, PATIENCE).catch(() =>
      assert.fail('not read at the bottom')
    );
  });

  // Escape belongs to a dialog that is open, also when it stays open (in its
  // reason field): it does not read the room. (The room's own reads are
  // held, so that only Escape could read it.)
  await check('Escape in a dialog does not read the room', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await controls('holdReads');
    await open(escaped);
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const reason = page.locator('textarea[name="reasonInput"]');
    await reason.waitFor(PATIENCE);
    await reason.focus();
    await page.keyboard.press('Escape');
    await pause(SETTLE);
    const escapes = (await controls('reads')).filter(
      ({ roomId, method }) => roomId === escaped.roomId && method === 'room.markRead'
    );
    assert.equal(escapes.length, 0, 'Escape in the dialog read the room');
    await page.mouse.click(4, 4);
    await reason.waitFor({ state: 'detached', ...PATIENCE });
    await controls('releaseReads');
  });

  // An Escape the composer uses, to close its suggestions or to end an
  // edit, is not one that reads the room; an Escape in the composer with
  // nothing to close still reads it, as in v1.9.3.
  await check('Escape that closes suggestions or ends an edit does not read the room', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    const escapes = async () =>
      (await controls('reads')).filter(
        ({ roomId, method }) => roomId === suggested.roomId && method === 'room.markRead'
      ).length;
    await controls('holdReads');
    await open(suggested);
    // The own message to edit is the newest: in view, its editor is too.
    await toBottom();
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await composer.click();
    await page.keyboard.type(`@${friend.userId.slice(1, 4)}`);
    const suggestions = page.getByText('Mentions', { exact: true });
    await suggestions.waitFor(PATIENCE).catch(() => assert.fail('no suggestions'));
    await composer.focus();
    await page.keyboard.press('Escape');
    await suggestions.waitFor({ state: 'detached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await escapes(), 0, 'Escape that closed the suggestions read the room');
    const own = timeline.locator('[data-item-id]').filter({ hasText: 'Suggested mine' }).last();
    await own.hover();
    await page.getByRole('button', { name: 'Edit message' }).click(PATIENCE);
    // The message's own editor, in place of its text.
    const editing = timeline.locator('[data-slate-editor]');
    await editing.waitFor(PATIENCE).catch(() => assert.fail('no edit'));
    await editing.click();
    await page.keyboard.press('Escape');
    await editing.waitFor({ state: 'detached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await escapes(), 0, 'Escape that ended the edit read the room');
    // Escape that drops a reply being written is the reply's too.
    const theirs = timeline
      .locator('[data-item-id]')
      .filter({ hasText: `${suggested.name} unread` })
      .last();
    await theirs.hover();
    await theirs.getByRole('button', { name: 'Reply', exact: true }).click(PATIENCE);
    const cancelReply = page.getByRole('button', { name: 'Cancel reply' });
    await cancelReply.waitFor(PATIENCE).catch(() => assert.fail('no reply'));
    await composer.focus();
    await page.keyboard.press('Escape');
    await cancelReply.waitFor({ state: 'detached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await escapes(), 0, 'Escape that dropped the reply read the room');
    await composer.focus();
    await page.keyboard.press('Escape');
    await eventually(async () => (await escapes()) === 1, PATIENCE).catch(() =>
      assert.fail('Escape with nothing to close did not read the room')
    );
    await controls('releaseReads');
  });

  // Mark as Read next to Jump to Unread, refused: the room stays unread and
  // the offer stays up, to be pressed again.
  await check('a refused Mark as Read keeps the offer', async () => {
    await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(false));
    try {
      await open(offered);
      const jump = page.getByText('Jump to Unread', { exact: true });
      const markRead = page.getByText('Mark as Read', { exact: true });
      await jump.waitFor(PATIENCE);
      await page.evaluate(() => Reflect.get(window, 'readControls').failReads(1));
      await markRead.click(PATIENCE);
      await pause(SETTLE);
      assert.equal(await jump.count(), 1, 'the offer went with a refused read');
      assert.equal(await fullyRead(offered), offered.read, 'read although refused');
      await markRead.click(PATIENCE);
      await jump.waitFor({ state: 'detached', ...PATIENCE });
      await readUpTo(offered, offered.latest);
    } finally {
      await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(true));
    }
  });

  // A message that comes while the read of the one before it is on its way
  // is read after that read ends, never beside it: an older read cannot end
  // after a newer one.
  await check('a newer read waits for the one on its way', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await open(overlap);
    await toBottom();
    await controls('holdReads');
    try {
      const first = await friend.send(overlap.roomId, `${overlap.name} first`);
      await eventually(async () => (await controls('heldReadCount')) === 1, PATIENCE).catch(() =>
        assert.fail('the first message was not read')
      );
      const text = `${overlap.name} second`;
      const second = await friend.send(overlap.roomId, text);
      await timeline.locator('[data-item-id]').filter({ hasText: text }).first().waitFor(PATIENCE);
      await pause(SETTLE);
      const held = (await controls('reads')).filter(
        ({ roomId, method }) => roomId === overlap.roomId && method === 'timeline.markRead'
      );
      assert.equal(
        await controls('heldReadCount'),
        1,
        `a second read started beside the first: ${JSON.stringify(held.slice(-3))}`
      );
      assert.equal(held[held.length - 1].upTo, first);
      // The second was seen: it is read once the first read ends, also when
      // the user has looked away by then.
      await controls('setFocus', false);
      await controls('releaseReads');
      await readUpTo(overlap, second);
    } finally {
      await controls('releaseReads');
      await controls('setFocus', true);
    }
  });

  // A read refused after the room was left is not tried again: the view
  // that asked for it is gone.
  await check('a read refused after leaving the room is not tried again', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await open(leftRoom);
    await toBottom();
    // Every read refused, four seconds after it was asked for: the room is
    // left before the answer comes.
    await controls('failReads', 1000, 4000);
    try {
      const tries = async () =>
        (await controls('reads')).filter(
          ({ roomId, method }) => roomId === leftRoom.roomId && method === 'timeline.markRead'
        ).length;
      const earlier = await tries();
      const text = `${leftRoom.name} just before leaving`;
      await friend.send(leftRoom.roomId, text);
      await timeline.locator('[data-item-id]').filter({ hasText: text }).first().waitFor(PATIENCE);
      await eventually(async () => (await tries()) > earlier, PATIENCE).catch(() =>
        assert.fail('the message was not read')
      );
      const before = await tries();
      await open(origin);
      // The refusal comes, and a try again would follow a second later.
      await pause(6000);
      assert.equal(await tries(), before, 'reads of the room left went on');
    } finally {
      await controls('failReads', 0);
    }
  });

  // A thread's read the homeserver refuses is tried again while the thread
  // stays on screen, also when nothing else happens in it afterwards.
  await check('a refused thread read is tried again', async () => {
    await open(threaded);
    await timeline.locator(`[data-thread-root="${threaded.latest}"]`).first().click(PATIENCE);
    await page.getByTestId('thread-header').waitFor(PATIENCE);
    const tries = (reply) =>
      page.evaluate(
        ([id, wanted]) =>
          Reflect.get(window, 'readControls')
            .reads()
            .filter(
              ({ roomId, method, upTo }) =>
                roomId === id && method === 'timeline.markRead' && upTo === wanted
            ),
        [threaded.roomId, reply]
      );
    await eventually(
      async () => (await tries(threadReply)).some(({ answer }) => answer === 'ok'),
      PATIENCE
    ).catch(() => assert.fail('the open thread was not read'));
    await pause(SETTLE);
    // Refused once everything the reply changes has settled: only a try
    // again of the read itself can read it then.
    await page.evaluate(() => Reflect.get(window, 'readControls').failReads(1, 5000));
    const later = await friend.sendEvent(threaded.roomId, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Threaded later',
      'm.relates_to': { rel_type: 'm.thread', event_id: threaded.latest },
    });
    await eventually(
      async () => (await tries(later)).some(({ answer }) => answer === 'ok'),
      PATIENCE
    ).catch(async () => assert.fail(`not tried again: ${JSON.stringify(await tries(later))}`));
    assert.equal((await tries(later))[0].answer, 'refused for the test');
    await page.keyboard.press('Escape');
  });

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
            /(?:Typing|Holding|Escaping) (?:live|away|unread|newest)(?: \d+)?/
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
              /(?:Typing|Holding|Escaping) (?:live|away|unread|newest)(?: \d+)?/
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

  // A read the homeserver refuses leaves the room unread and its offer up,
  // and is tried again: the room ends up read.
  await check('a refused read is tried again', async () => {
    await page.evaluate(() => Reflect.get(window, 'readControls').failReads(1));
    await open(refused);
    await eventually(async () => (await fullyRead(refused)) === refused.latest, PATIENCE).catch(
      async () =>
        assert.fail(`not read after a refusal: the marker is on ${await fullyRead(refused)}`)
    );
    const tries = await page.evaluate(
      (id) =>
        Reflect.get(window, 'readControls')
          .reads()
          .filter(({ roomId, method }) => roomId === id && method === 'timeline.markRead'),
      refused.roomId
    );
    assert.ok(tries.length >= 2, `tried once only: ${JSON.stringify(tries)}`);
    assert.equal(tries[0].answer, 'refused for the test');
  });
} finally {
  await browser.close();
}
results.forEach((line) => console.log(line));
assert.deepEqual(errors, []);
assert.ok(
  results.every((line) => line.startsWith('PASS')),
  'every case reopens at the bottom'
);
console.log('PASS read position');
