// What the read-position and read-guards suites share: the two accounts,
// rooms read up to a message in the states found in long-used accounts, and
// the page signed in as the first account with the read controls installed
// (`readControls.mjs`), with the steps a case is made of. Every case runs and
// is reported; a suite fails if any does.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './homeserver.mjs';
import { installReadControls } from './readControls.mjs';

export const PATIENCE = { timeout: 60_000 };
// Longer than the timeline waits before it reads and decides on Jump to Unread.
export const SETTLE = 2500;
export const UNREAD = 12;
const FAR = 70;
const FARTHER = 150;
export const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');

/**
 * The accounts and the room maker; the process ends here, skipped, without
 * a homeserver and two accounts.
 */
export const readAccounts = async () => {
  if (!homeserver || accounts.length < 2) {
    console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
    process.exit(0);
  }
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
      target.hidden = (
        await me.setState(roomId, 'org.example.hidden', '', { kept: true })
      ).event_id;
    }
    if (shape === 'reaction last') {
      target.reaction = await friend.sendEvent(roomId, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: latest, key: '👍' },
      });
    }
    return target;
  };

  return { me, friend, markers, room };
};

/** The page, signed in as the first account once `signIn` is called. */
export const readPage = async (me) => {
  const engines = { chromium, firefox, webkit };
  const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
  const browser = engines[browserName]
    ? await engines[browserName].launch({ headless: true })
    : await chromium.launch({ channel: browserName, headless: true });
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

  /** Signs in and opens `first`, a room that is there from the start. */
  const signIn = async (first) => {
    await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
    await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
    await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.locator(`[data-room-id="${first.roomId}"]`).first().waitFor(PATIENCE);
    await open(first);
  };

  /** Closes the browser, reports every case, and fails if any did. */
  const finish = async (done) => {
    await browser.close();
    results.forEach((line) => console.log(line));
    assert.deepEqual(errors, []);
    assert.ok(
      results.every((line) => line.startsWith('PASS')),
      'every case passes'
    );
    console.log(`PASS ${done}`);
  };

  return {
    browser,
    page,
    timeline,
    fullyRead,
    readUpTo,
    open,
    view,
    toBottom,
    check,
    signIn,
    finish,
  };
};
