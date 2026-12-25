// Drives what the app does with unread messages, in the real app against a
// real homeserver: the way to where reading stopped when it is further back
// than what a room has loaded, marking a room as read without going there
// (also one whose newest message is a thread reply, which must stay read on
// another device), and the counts the room list and the tab's icon show
// (pings in direct chats, muted rooms, thread replies, nothing left once a
// room is read, also after a reload, a room set to ignore its messages,
// settings changed in another tab, `@room` from anyone, and the counts after
// a reload with the homeserver out of reach). It needs what the `app` suite
// needs; see the README.

import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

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
const OLD = 20;
const NEW = 90;
// Each message has a first line of its own to look for, and enough lines to
// take up room: a room loads more by itself while what it shows is short.
const oldLine = (index) => `old-${String(index).padStart(3, '0')}`;
const newLine = (index) => `new-${String(index).padStart(3, '0')}`;
const FILLER = ['and a line', 'and another', 'and one more'];

/**
 * A proxy in front of the homeserver that can act as if it were out of
 * reach: every request then fails without an answer the browser can read
 * (`down`), or only the syncs do (`syncDown`). It serves no well-known
 * file, so that an account signed in through it stays on it, and notes the
 * path of every request it lets through (`seen`).
 */
const outage = async (upstream) => {
  const switchboard = { url: '', down: false, syncDown: false, seen: [], close: () => {} };
  const server = http.createServer((incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    const sync = target.pathname.endsWith('/sync');
    if (
      switchboard.down ||
      (switchboard.syncDown && sync) ||
      target.pathname.startsWith('/.well-known/')
    ) {
      outgoing.writeHead(target.pathname.startsWith('/.well-known/') ? 404 : 502);
      outgoing.end();
      return;
    }
    // An empty read marker (a body of `{}`, two bytes) moves no receipt or
    // marker: the account's presence heartbeat (Synapse, Continuwuity). It
    // is noted as such, apart from the ones that mark something read.
    const empty = incoming.headers['content-length'] === '2' ? ' (empty)' : '';
    switchboard.seen.push(`${incoming.method} ${target.pathname}${empty}`);
    const request = http.request(
      target,
      { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
      (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      }
    );
    request.on('error', () => outgoing.destroy());
    outgoing.on('close', () => {
      if (!outgoing.writableFinished) request.destroy();
    });
    incoming.pipe(request);
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  switchboard.url = `http://127.0.0.1:${port}`;
  switchboard.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return switchboard;
};

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
// The device that is started again without its syncs.
/** @type {import('playwright-core').Page | undefined} */
let kept;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  // Two rooms the account read up to a point, with far more written since
  // than a room loads when it opens.
  await me.setAccountData('m.direct', {});
  const fill = async (name) => {
    const roomId = await me.createRoom({ name, preset: 'public_chat' });
    await friend.join(roomId);
    let readUpTo;
    for (let index = 1; index <= OLD; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      readUpTo = await friend.send(roomId, [oldLine(index), ...FILLER].join('\n'));
    }
    await me.post(`/rooms/${encodeURIComponent(roomId)}/read_markers`, {
      'm.fully_read': readUpTo,
      'm.read': readUpTo,
    });
    let latest;
    for (let index = 1; index <= NEW; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      latest = await friend.send(roomId, [newLine(index), ...FILLER].join('\n'));
    }
    return { roomId, readUpTo, latest };
  };
  const harbor = await fill('Harbor');
  const quay = await fill('Quay');
  // A direct chat, and a room the account will mute.
  const chat = await friend.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  await me.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  const cellar = await me.createRoom({ name: 'Cellar', preset: 'public_chat' });
  await friend.join(cellar);
  // A room whose newest message is a reply in a thread. A device that has
  // not opened it holds only that reply.
  const inThread = (root, body) => ({
    msgtype: 'm.text',
    body,
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: root,
      is_falling_back: true,
      'm.in_reply_to': { event_id: root },
    },
  });
  const pier = await me.createRoom({ name: 'Pier', preset: 'public_chat' });
  await friend.join(pier);
  const pierRoot = await friend.send(pier, 'pier root');
  for (let index = 1; index <= 3; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(pier, `pier line ${index}`);
  }
  await friend.sendEvent(pier, 'm.room.message', inThread(pierRoot, 'pier thread reply'));
  // A room the account sets to ignore its messages.
  const attic = await me.createRoom({ name: 'Attic', preset: 'public_chat' });
  await friend.join(attic);
  // A room where the friend may not notify the whole room.
  const porch = await me.createRoom({ name: 'Porch', preset: 'public_chat' });
  await friend.join(porch);

  // Each browser context is a device of its own.
  const signIn = async (server = homeserver) => {
    const context = await browser.newContext();
    // The test homeserver is the app's only and default one, so that no step
    // of the suite looks up a public homeserver.
    await context.route('**/config.json', (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [server],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
    );
    const tab = await context.newPage();
    tab.on('pageerror', (error) => errors.push(error.message));
    tab.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
    await tab.goto(`${base}/#/login/${encodeURIComponent(server)}/`);
    await tab.locator('input[name="usernameInput"]').fill(accounts[0].user);
    await tab.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await tab.getByRole('button', { name: 'Sign In', exact: true }).click();
    return tab;
  };
  page = await signIn();

  // Read at once: a badge can go away between two reads. An unread row is
  // marked on the row itself (`data-highlight`); only a count has a badge.
  const badgeOn = (tab, roomId) =>
    tab.locator(`[data-room-id="${roomId}"]`).evaluateAll((rows) => {
      const row = rows.find((el) => el.getAttribute('data-highlight') === 'true');
      if (!row) return undefined;
      const badge = row.querySelector('[data-testid="unread-badge"]');
      return {
        count: badge ? Number(badge.getAttribute('data-count')) : 0,
        highlight: badge?.getAttribute('data-highlight') === 'true',
      };
    });
  const badgeOf = (roomId) => badgeOn(page, roomId);
  // A row under the pointer shows its options instead of its badge, so
  // the pointer is moved off the rows before a badge is read.
  const away = async (tab) => {
    const size = tab.viewportSize() ?? { width: 1280, height: 720 };
    await tab.mouse.move(size.width - 2, size.height - 2);
    const hovered = await tab.locator('[data-room-id]:hover').count();
    assert.equal(hovered, 0, 'a room row is still under the pointer');
  };
  const homeBadge = () =>
    page.getByTestId('home-tab').locator('[data-testid="unread-badge"]').count();
  const icon = () => page.evaluate(() => document.querySelector('#favicon')?.dataset.state ?? '');
  const anyBadge = () =>
    page
      .locator('[data-room-id][data-highlight="true"], [data-room-id] [data-testid="unread-badge"]')
      .count();

  // The room is marked as read from its row, without being opened, while
  // all this device holds of it is the thread reply.
  const pierRow = page.locator(`[data-room-id="${pier}"]`);
  await pierRow.waitFor(PATIENCE);
  await eventually(async () => (await badgeOf(pier)) !== undefined, PATIENCE);
  await pierRow.hover();
  await pierRow.getByRole('button', { name: 'Room options' }).click();
  await page.getByRole('button', { name: 'Mark as Read' }).click();
  await away(page);
  await eventually(async () => (await badgeOf(pier)) === undefined, PATIENCE);
  // Opening it marks its own messages read, which end before the thread
  // reply; that takes nothing back.
  await pierRow.getByText('Pier', { exact: true }).click();
  await page.getByTestId('timeline').getByText('pier line 3').waitFor(PATIENCE);
  await page.waitForTimeout(3000);
  await page.goto(`${base}/#/home/`);
  await pierRow.waitFor(PATIENCE);
  await away(page);
  await page.waitForTimeout(2000);
  assert.equal(await badgeOf(pier), undefined);

  const timeline = page.getByTestId('timeline');
  const open = async (room, name) => {
    await page
      .locator(`[data-room-id="${room.roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
    await timeline
      .locator('[data-item-id]')
      .filter({ hasText: newLine(NEW) })
      .first()
      .waitFor(PATIENCE);
  };
  const onScreen = (text) =>
    eventually(
      () =>
        timeline.evaluate((scroll, wanted) => {
          const view = scroll.getBoundingClientRect();
          return Array.from(scroll.querySelectorAll('[data-item-id]')).some((row) => {
            const box = row.getBoundingClientRect();
            return (
              row.innerText.split('\n').includes(wanted) &&
              box.bottom > view.top &&
              box.top < view.bottom
            );
          });
        }, text),
      PATIENCE
    );
  const fullyRead = async (room) =>
    (
      await me
        .get(
          `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
            room.roomId
          )}/account_data/m.fully_read`
        )
        .catch(() => undefined)
    )?.event_id;
  const jump = page.getByText('Jump to Unread', { exact: true });
  const markRead = page.getByText('Mark as Read', { exact: true });

  // The window out of focus, so that nothing is read: a room that shows its
  // newest message in a focused window is read at once (as in v1.9.3), and
  // its offer goes with that.
  const focusAway = (gone) =>
    page.evaluate((value) => {
      const own = Reflect.get(window, 'ownHasFocus') ?? Document.prototype.hasFocus;
      Reflect.set(window, 'ownHasFocus', own);
      Document.prototype.hasFocus = value ? () => false : () => own.call(document);
      document.dispatchEvent(new FocusEvent(value ? 'focusout' : 'focusin'));
    }, gone);
  await focusAway(true);
  // The room opens at its newest message. Where reading stopped is not
  // among what is loaded, and the room says how to get there.
  await open(harbor, 'Harbor');
  await jump.waitFor(PATIENCE);
  await markRead.waitFor(PATIENCE);
  // Out of focus, nothing is read while that is on offer.
  await page.waitForTimeout(2000);
  assert.equal(await fullyRead(harbor), harbor.readUpTo);

  // The jump shows the last message that was read, and the first new one.
  await jump.click();
  await onScreen(oldLine(OLD));
  await timeline
    .locator('[data-item-id]')
    .filter({ hasText: newLine(1) })
    .first()
    .waitFor(PATIENCE);
  assert.equal(await jump.count(), 0);

  // Back at the newest message, with the focus back, the offer is not made
  // again, and the room becomes read.
  await page.getByText('Jump to Latest').click();
  await onScreen(newLine(NEW));
  await focusAway(false);
  await eventually(async () => (await fullyRead(harbor)) === harbor.latest, PATIENCE);
  assert.equal(await jump.count(), 0);

  // The other room is marked as read from where it stands, with its offer.
  await focusAway(true);
  await open(quay, 'Quay');
  await markRead.click(PATIENCE);
  await jump.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await fullyRead(quay)) === quay.latest, PATIENCE);
  await onScreen(newLine(NEW));
  await focusAway(false);

  // In a direct chat every message is a ping: the chat's count says so, and
  // so does the tab's icon.
  await page.goto(`${base}/#/direct/`);
  await friend.send(chat, 'are you around?');
  await eventually(async () => (await badgeOf(chat))?.highlight === true, PATIENCE);
  assert.deepEqual(await badgeOf(chat), { count: 1, highlight: true });
  await eventually(async () => (await icon()) === 'highlight', PATIENCE);

  // A muted room shows nothing, not even for a mention.
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${cellar}"]`).getByText('Cellar', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Cellar', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Mute this room' }).click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.goto(`${base}/#/home/`);
  await friend.sendEvent(cellar, 'm.room.message', {
    msgtype: 'm.text',
    body: 'you of all people',
    'm.mentions': { user_ids: [me.userId] },
  });
  // A message that comes after it shows that the mention has arrived too.
  await friend.send(chat, 'one more thing');
  await page.goto(`${base}/#/direct/`);
  await eventually(async () => (await badgeOf(chat))?.count === 2, PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${cellar}"]`).waitFor(PATIENCE);
  assert.equal(await badgeOf(cellar), undefined);

  // A reply in a thread makes a room that was read unread again, and
  // marking the room as read takes the thread in.
  await friend.sendEvent(
    harbor.roomId,
    'm.room.message',
    inThread(harbor.latest, 'about that last one')
  );
  await eventually(async () => (await badgeOf(harbor.roomId)) !== undefined, PATIENCE);
  await open(harbor, 'Harbor');
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Mark as Read' }).click();
  await eventually(async () => (await badgeOf(harbor.roomId)) === undefined, PATIENCE);

  // Rooms read to the end show nothing unread, also after a reload.
  await page.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await page.getByTestId('timeline').getByText('one more thing').waitFor(PATIENCE);
  // A room opened and left at once is not read; this one is looked at.
  await eventually(async () => (await badgeOf(chat)) === undefined, PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${quay.roomId}"]`).waitFor(PATIENCE);
  await eventually(async () => (await anyBadge()) === 0 && (await icon()) === 'none', PATIENCE);
  await page.reload();
  await page.locator(`[data-room-id="${quay.roomId}"]`).waitFor(PATIENCE);
  await page.goto(`${base}/#/direct/`);
  await page.locator(`[data-room-id="${chat}"]`).waitFor(PATIENCE);
  // Long enough for the first syncs after the reload to have come in.
  await page.waitForTimeout(5000);
  assert.equal(await anyBadge(), 0);
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${quay.roomId}"]`).waitFor(PATIENCE);
  assert.equal(await anyBadge(), 0);
  assert.equal(await icon(), 'none');

  // A room set to Nothing shows its messages in its own row only: not
  // in the Home tab, not in the tab's icon. A ping in it shows everywhere.
  await page.locator(`[data-room-id="${attic}"]`).getByText('Attic', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Attic', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await page
    .getByRole('group', { name: 'Any message' })
    .getByRole('menuitemradio', { name: 'Nothing', exact: true })
    .click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${attic}"]`).waitFor(PATIENCE);
  await away(page);
  await friend.send(attic, 'nothing to see up here');
  await eventually(async () => (await badgeOf(attic)) !== undefined, PATIENCE);
  assert.deepEqual(await badgeOf(attic), { count: 0, highlight: false });
  assert.equal(await homeBadge(), 0);
  assert.equal(await icon(), 'none');
  await friend.sendEvent(attic, 'm.room.message', {
    msgtype: 'm.text',
    body: 'except for you',
    'm.mentions': { user_ids: [me.userId] },
  });
  await eventually(async () => (await badgeOf(attic))?.highlight === true, PATIENCE);
  assert.equal(await homeBadge(), 1);
  await eventually(async () => (await icon()) === 'highlight', PATIENCE);
  await page.locator(`[data-room-id="${attic}"]`).getByText('Attic', { exact: true }).click();
  await page.getByTestId('timeline').getByText('except for you').waitFor(PATIENCE);
  // Looked at long enough, it is read.
  await away(page);
  await eventually(async () => (await badgeOf(attic)) === undefined, PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${attic}"]`).waitFor(PATIENCE);
  await away(page);
  assert.equal(await badgeOf(attic), undefined);

  // Settings changed in one tab reach the others, so a tab left open never
  // hands the backend rules older than what another tab saved. The second
  // tab is open while the first makes every room's messages count; the
  // second then changes a room of its own, which hands over all its rules.
  const second = await page.context().newPage();
  second.on('pageerror', (error) => errors.push(error.message));
  await second.goto(`${base}/#/home/`);
  await second.locator(`[data-room-id="${attic}"]`).waitFor(PATIENCE);
  const setRoomLevel = async (level) => {
    await page.evaluate((room) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      settings.notificationSettings = settings.notificationSettings ?? {};
      settings.notificationSettings.defaults = {
        ...settings.notificationSettings.defaults,
        room,
      };
      localStorage.setItem('settings', JSON.stringify(settings));
    }, level);
    await page.reload();
    await page.locator(`[data-room-id="${attic}"]`).waitFor(PATIENCE);
  };
  await setRoomLevel('notify_loud');
  await second.locator(`[data-room-id="${attic}"]`).getByText('Attic', { exact: true }).click();
  await second.getByTestId('room-title').getByText('Attic', { exact: true }).waitFor(PATIENCE);
  await second.getByRole('button', { name: 'More options' }).click();
  // Its name goes on with what the first device chose.
  await second.getByRole('button', { name: 'Notifications Nothing', exact: true }).click();
  await second
    .getByRole('group', { name: 'Any message' })
    .getByRole('menuitemradio', { name: 'Unread', exact: true })
    .click();
  await second.keyboard.press('Escape');
  await second.keyboard.press('Escape');
  // Harbor is a room at the default level, read to the end.
  await second.waitForTimeout(1000);
  await friend.send(harbor.roomId, 'counted now');
  await away(page);
  await eventually(async () => (await badgeOf(harbor.roomId)) !== undefined, PATIENCE);
  assert.deepEqual(await badgeOf(harbor.roomId), { count: 1, highlight: true });
  await second.close();
  // Back to where it was: the level is the account's, and the device below
  // is to count nothing but what names the user.
  await setRoomLevel('show_unread');
  // Read again, for the device below.
  await open(harbor, 'Harbor');
  await away(page);
  await eventually(async () => (await badgeOf(harbor.roomId)) === undefined, PATIENCE);

  // A second device reaches the homeserver through a switch that can put
  // it out of reach.
  const cut = await outage(homeserver);
  kept = await signIn(cut.url);
  await kept.locator(`[data-room-id="${porch}"]`).waitFor(PATIENCE);
  // A second device is asked once to verify itself. Left unanswered, the
  // question comes up again with each start of it below, over the room that
  // is to be read there, and a covered room is not read.
  await kept.getByTestId('verify-later').click(PATIENCE);

  // `@room` from someone without the power to notify the whole room is a
  // mention all the same, as in earlier versions: a red count, not a dot.
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${porch}"]`).waitFor(PATIENCE);
  await away(page);
  await friend.send(porch, '@room the porch light is on');
  await eventually(async () => (await badgeOf(porch))?.highlight === true, PATIENCE);
  assert.deepEqual(await badgeOf(porch), { count: 1, highlight: true });

  // A device keeps what each room showed. More is written after the
  // mention than the device loads of the room when it starts again, so the
  // mention is not among the messages it has at hand then. Started again
  // while the homeserver is out of reach (its only tab closed, so that the
  // backend ends with it, and opened again), it shows the room as before,
  // at once, and for as long as no sync comes in; and the same once the
  // homeserver is back.
  await away(kept);
  await eventually(async () => (await badgeOn(kept, porch))?.highlight === true, PATIENCE);
  const porchLines = [];
  for (let index = 1; index <= 140; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    porchLines.push(await friend.send(porch, `porch line ${index}`));
  }
  // Long enough for the lines to come in and the room's count to be kept.
  await kept.waitForTimeout(5000);
  assert.deepEqual(await badgeOn(kept, porch), { count: 1, highlight: true });
  cut.down = true;
  const keptDevice = kept.context();
  await kept.close();
  kept = await keptDevice.newPage();
  kept.on('pageerror', (error) => errors.push(error.message));
  await kept.goto(`${base}/#/home/`);
  await kept.locator(`[data-room-id="${porch}"]`).waitFor(PATIENCE);
  await away(kept);
  assert.deepEqual(await badgeOn(kept, porch), { count: 1, highlight: true });
  await kept.waitForTimeout(5000);
  await away(kept);
  assert.deepEqual(await badgeOn(kept, porch), { count: 1, highlight: true });
  cut.down = false;
  await kept.waitForTimeout(5000);
  await away(kept);
  assert.deepEqual(await badgeOn(kept, porch), { count: 1, highlight: true });

  // Read up to its next to last line elsewhere (the fully-read marker
  // alone), the room stays unread by its last line, with nothing above to
  // offer a jump to. Started again while only its syncs fail, the device
  // shows the room as kept. Opened on that say, and looked at, the room is
  // not marked read: nothing of this run has counted it yet, and its count
  // may be one that another device has read since. Once a sync comes in and
  // the room is counted, the room being looked at is marked read.
  await me.post(`/rooms/${encodeURIComponent(porch)}/read_markers`, {
    'm.fully_read': porchLines[138],
  });
  await eventually(async () => {
    await away(kept);
    return (await badgeOn(kept, porch))?.highlight !== true;
  }, PATIENCE);
  // Long enough for the room's count to be kept.
  await kept.waitForTimeout(5000);
  await away(kept);
  const lastLineUnread = await badgeOn(kept, porch);
  cut.syncDown = true;
  await kept.close();
  kept = await keptDevice.newPage();
  kept.on('pageerror', (error) => errors.push(error.message));
  await kept.goto(`${base}/#/home/`);
  await kept.locator(`[data-room-id="${porch}"]`).waitFor(PATIENCE);
  await away(kept);
  assert.deepEqual(await badgeOn(kept, porch), lastLineUnread);
  const receipts = () =>
    cut.seen.filter(
      (line) =>
        // A browser's preflight (OPTIONS) goes with the request it precedes.
        !line.startsWith('OPTIONS ') &&
        ((line.includes('/read_markers') && !line.endsWith(' (empty)')) ||
          line.includes('/receipt/'))
    );
  cut.seen.length = 0;
  await kept.locator(`[data-room-id="${porch}"]`).getByText('Porch', { exact: true }).click();
  await kept.getByTestId('room-title').getByText('Porch', { exact: true }).waitFor(PATIENCE);
  await kept
    .getByTestId('timeline')
    .locator('[data-item-id]')
    .filter({ hasText: 'porch line 140' })
    .first()
    .waitFor(PATIENCE);
  await kept.waitForTimeout(6000);
  assert.deepEqual(receipts(), [], 'no receipt on the say of a kept count');
  cut.syncDown = false;
  await eventually(async () => receipts().length > 0, PATIENCE);

  // A room read by its receipt to its end, with the fully-read marker far
  // above: its kept count is nothing. More comes while the device is off.
  // Started again while only its syncs fail, the room opens on that kept
  // nothing, and nothing is read on that say. Once the syncs return and the
  // room is counted, the room, which shows its newest message, is read to
  // its end: no offer is left up to the old marker.
  const landing = await me.createRoom({ name: 'Landing', preset: 'public_chat' });
  await friend.join(landing);
  const landingLine = (index) => `landing line ${String(index).padStart(3, '0')}`;
  const landingLines = [];
  for (let index = 1; index <= 60; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    landingLines.push(await friend.send(landing, landingLine(index)));
  }
  await me.post(`/rooms/${encodeURIComponent(landing)}/read_markers`, {
    'm.fully_read': landingLines[0],
    'm.read': landingLines[59],
  });
  await kept.goto(`${base}/#/home/`);
  await kept.locator(`[data-room-id="${landing}"]`).waitFor(PATIENCE);
  await away(kept);
  await eventually(async () => (await badgeOn(kept, landing)) === undefined, PATIENCE);
  // Long enough for the room's count to be kept.
  await kept.waitForTimeout(5000);
  await kept.close();
  for (let index = 61; index <= 100; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(landing, landingLine(index));
  }
  cut.syncDown = true;
  kept = await keptDevice.newPage();
  kept.on('pageerror', (error) => errors.push(error.message));
  await kept.goto(`${base}/#/home/`);
  await kept.locator(`[data-room-id="${landing}"]`).waitFor(PATIENCE);
  await kept.locator(`[data-room-id="${landing}"]`).getByText('Landing', { exact: true }).click();
  await kept.getByTestId('room-title').getByText('Landing', { exact: true }).waitFor(PATIENCE);
  const landingTimeline = kept.getByTestId('timeline');
  await landingTimeline
    .locator('[data-item-id]')
    .filter({ hasText: landingLine(60) })
    .first()
    .waitFor(PATIENCE);
  await kept.waitForTimeout(3000);
  cut.seen.length = 0;
  cut.syncDown = false;
  await landingTimeline
    .locator('[data-item-id]')
    .filter({ hasText: landingLine(100) })
    .first()
    .waitFor(PATIENCE);
  // At its newest message (some homeservers open it at the old line).
  await landingTimeline.evaluate((scroll) => {
    // eslint-disable-next-line no-param-reassign
    scroll.scrollTop = scroll.scrollHeight;
  });
  await eventually(async () => receipts().length > 0, PATIENCE).catch(() =>
    assert.fail('the room showing its newest message was not read')
  );
  await kept.waitForTimeout(2000);
  assert.equal(await kept.getByText('Jump to Unread', { exact: true }).count(), 0);
  await kept.context().close();
  cut.close();

  // A device signed in afterwards finds the rooms read as well, the one
  // marked from its row included, also once it holds that room's messages.
  const other = await signIn();
  const otherPier = other.locator(`[data-room-id="${pier}"]`);
  await otherPier.waitFor(PATIENCE);
  await otherPier.hover();
  // Long enough for the rooms to be readied and their counts redone.
  await other.waitForTimeout(6000);
  await away(other);
  // A new message in the direct chat is a ping there: the badges can be
  // read on that device.
  await other.goto(`${base}/#/direct/`);
  await other.locator(`[data-room-id="${chat}"]`).waitFor(PATIENCE);
  await friend.send(chat, 'welcome to the new device');
  await away(other);
  await eventually(async () => (await badgeOn(other, chat))?.highlight === true, PATIENCE);
  await other.goto(`${base}/#/home/`);
  await otherPier.waitFor(PATIENCE);
  await away(other);
  // The mute travels with the account: the muted room shows nothing there
  // either, not even its mention.
  const quietRooms = [pier, harbor.roomId, quay.roomId, cellar];
  const otherBadges = await Promise.all(quietRooms.map((roomId) => badgeOn(other, roomId)));
  assert.deepEqual(otherBadges, [undefined, undefined, undefined, undefined], quietRooms.join(' '));
  await other.context().close();

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    if (page) {
      const badges = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid="unread-badge"]')).map((el) => ({
            room: el.closest('[data-room-id]')?.getAttribute('data-room-id'),
            count: el.getAttribute('data-count'),
            highlight: el.getAttribute('data-highlight'),
          }))
        )
        .catch(() => []);
      const favicon = await page
        .evaluate(() => document.querySelector('#favicon')?.dataset.state)
        .catch(() => undefined);
      console.error(['BADGES', JSON.stringify({ badges, favicon })].join(': '));
    }
    if (kept && !kept.isClosed()) {
      const view = await kept
        .evaluate(() => ({
          over: document.querySelector('#portalContainer')?.innerText.slice(0, 500),
          body: document.body.innerText.slice(0, 1500),
        }))
        .catch(() => undefined);
      console.error(['KEPT', kept.url(), JSON.stringify(view)].join(': '));
    }
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      jump: true,
      markRead: true,
      directPing: true,
      muted: true,
      thread: true,
      readAfterReload: true,
      ignored: true,
      otherTabs: true,
      atRoomFromAnyone: true,
      keptAfterReload: true,
      noReadOnAKeptCount: true,
      offerWaitsForThisRunsCount: true,
      readOnAnotherDevice: true,
    })
  );
} finally {
  await browser.close();
}
