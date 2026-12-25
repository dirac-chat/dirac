// The search beside the room while messages are sent: a result opened in the
// timeline, then everything one writes in that room (a message, a reply, an
// edit, a reaction, a file, a thread), what others write in it, and the ways
// back to its newest messages. None of them is an act on the search, so none
// of them may change it: every frame, its column, its rows (the same
// elements, in the same order), the words in the bar and the place of the
// list are what they were. Checked in a room that is not encrypted, which the
// homeserver searches, and in an encrypted one, which this device's index
// does. It needs what the `search` suite needs; see the README. With
// SEARCH_SEND_PROBE=1 it only reports what it sees.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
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
const probe = process.env.SEARCH_SEND_PROBE === '1';

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** Messages in each room that the search finds. */
const FOUND = 30;
/** How long the search is watched after each act, its refreshes included. */
const SETTLE_MS = 2_500;

const errors = [];
const results = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const appConfig = {
  defaultHomeserver: 0,
  homeserverList: [homeserver],
  allowCustomHomeservers: false,
  hashRouter: { enabled: true, basename: '/' },
};

/** Starts writing down, every frame, what of the search is not as it is now. */
const watchSearch = (p) =>
  p.evaluate(() => {
    const find = () => {
      const column = document.querySelector('[data-testid="search-column"]');
      const rows = [...(column?.querySelectorAll('[data-testid="search-result"]') ?? [])];
      let scroller = rows[0]?.parentElement ?? null;
      while (scroller && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
        scroller = scroller.parentElement;
      }
      const bar = /** @type {HTMLInputElement | null} */ (
        document.querySelector('input[aria-label="Search messages"]')
      );
      const chips = [...document.querySelectorAll('[data-search-chip]')].map((c) => c.textContent);
      return { column, rows, scroller, bar, words: bar?.value, chips: chips.join('|') };
    };
    const was = find();
    const topOf = (row) =>
      Math.round(row.getBoundingClientRect().top - was.scroller.getBoundingClientRect().top);
    const atTop = was.rows.find((row) => topOf(row) + row.clientHeight > 1);
    const offset = topOf(atTop);
    const state = {
      frames: 0,
      rows: was.rows.length,
      scrollTop: Math.round(was.scroller.scrollTop),
      words: was.words,
      broken: {},
      running: true,
    };
    /** @type {any} */ (window).searchWatch = state;
    const note = (what, seen) => {
      state.broken[what] ??= { frame: state.frames, seen };
    };
    const look = () => {
      if (!state.running) return;
      state.frames += 1;
      const now = find();
      if (!now.column) note('column closed', window.location.hash.slice(0, 200));
      else if (now.column !== was.column) note('column made anew', '');
      if (now.bar !== was.bar) note('search bar made anew', '');
      if (now.words !== was.words) note('words in the bar', now.words);
      if (now.chips !== was.chips) note('filters in the bar', now.chips);
      const lost = was.rows.filter((row) => !row.isConnected).length;
      if (lost > 0) note('rows gone or made anew', lost);
      const kept = now.rows.filter((row) => was.rows.includes(row));
      if (kept.some((row, index) => row !== was.rows[index])) note('rows in another order', '');
      if (/Searching…/.test(now.column?.textContent ?? '')) note('shown as loading', '');
      if (atTop.isConnected && Math.abs(topOf(atTop) - offset) > 2) {
        note('place in the list', { was: offset, now: topOf(atTop) });
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });

const stopWatch = (p) =>
  p.evaluate(() => {
    const state = /** @type {any} */ (window).searchWatch;
    state.running = false;
    const { frames, rows, scrollTop, words, broken } = state;
    return { frames, rows, scrollTop, words, broken };
  });

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await me.setAccountData('m.direct', {});
  const space = await me.createRoom({
    name: 'Harbor',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  await friend.join(space);
  const deck = await me.createRoom({ name: 'Deck', preset: 'public_chat' });
  const cabin = await me.createRoom({
    name: 'Cabin',
    preset: 'public_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await friend.join(deck);
  await friend.join(cabin);
  await me.setState(space, 'm.space.child', deck, { via: [me.server] });
  await me.setState(space, 'm.space.child', cabin, { via: [me.server] });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route('**/config.json', (route) => route.fulfill({ json: appConfig }));
  page = await context.newPage();
  const p = page;
  await keepLinkPreviewsOff(p);
  await goOnUnverified(p);
  p.on('pageerror', (error) => errors.push(error.message));
  await p.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await p.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await p.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await p.getByRole('button', { name: 'Sign In', exact: true }).click();
  await p.locator(`[data-id="${space}"]`).first().waitFor(PATIENCE);
  await p
    .getByTestId('verify-later')
    .waitFor({ timeout: 20_000 })
    .then(() => continueForNow(p, PATIENCE))
    .catch(() => {});

  // Sent while the account is signed in, so that this device indexes the
  // encrypted room's as they arrive. Each is followed by one the search does
  // not find, for the replies, edits and reactions below.
  const found = { [deck]: [], [cabin]: [] };
  const beside = { [deck]: [], [cabin]: [] };
  for (let i = 1; i <= FOUND; i += 1) {
    for (const roomId of [deck, cabin]) {
      // eslint-disable-next-line no-await-in-loop
      found[roomId].push(await friend.send(roomId, `lantern at bell ${i}`));
      // eslint-disable-next-line no-await-in-loop
      beside[roomId].push(await me.send(roomId, `steady as she goes ${i}`));
    }
  }

  const timeline = p.getByTestId('timeline');
  const bar = p.getByRole('textbox', { name: 'Search messages' }).first();
  const column = p.getByTestId('search-column');
  const row = (id) => column.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  const message = (id) => timeline.locator(`[data-message-id="${id}"]`).first();
  const written = (text) => timeline.locator('[data-item-id]').filter({ hasText: text }).first();
  const search = async () => {
    await bar.click();
    await bar.fill('lantern');
    await bar.press('Enter');
    await column.waitFor(PATIENCE);
  };
  const openResult = (id) =>
    row(id).evaluate((element) =>
      [...element.querySelectorAll('button')]
        .find(
          (button) =>
            button.innerText.trim() === 'Open' || button.getAttribute('aria-label') === 'Open'
        )
        ?.click()
    );

  await p.locator(`[data-id="${space}"]`).first().click();
  await p.locator(`[data-room-id="${deck}"]`).first().click();
  await p.getByTestId('room-title').getByText('Deck', { exact: true }).waitFor(PATIENCE);
  await search();
  // Asked again until both searches know the newest messages.
  await eventually(
    async () => {
      if ((await row(found[deck].at(-1)).count()) && (await row(found[cabin].at(-1)).count())) {
        return true;
      }
      await search();
      await p.waitForTimeout(2_000);
      return false;
    },
    { timeout: 120_000 }
  );

  const rooms = [
    { roomId: deck, name: 'Deck', kind: 'not encrypted' },
    { roomId: cabin, name: 'Cabin', kind: 'encrypted' },
  ];
  for (const { roomId, name, kind } of rooms) {
    /* eslint-disable no-await-in-loop */
    // A result further down the list, in a part of the room that its newest
    // messages do not show.
    const at = 8;
    const opened = found[roomId][at];
    const near = beside[roomId][at];

    /**
     * Opens the result, scrolled to in the list, then does `act`: the search
     * is as it was in every frame, from before the act until it settled.
     *
     * @param {string} what
     * @param {() => Promise<unknown>} act
     * @param {{ words?: string, reopen?: boolean }} [options]
     */
    const keeps = async (what, act, { words, reopen = true } = {}) => {
      const lost = (await column.count()) === 0;
      if (lost) await search();
      if (lost || reopen) {
        await eventually(async () => {
          if ((await row(opened).count()) > 0) return true;
          await column
            .getByTestId('search-result')
            .last()
            .evaluate((element) => element.scrollIntoView({ block: 'end' }))
            .catch(() => {});
          return false;
        }, PATIENCE);
        await row(opened).evaluate((element) => element.scrollIntoView({ block: 'center' }));
        await p.waitForTimeout(600);
      }
      if (reopen) {
        await openResult(opened);
        await p.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
        await message(opened).waitFor(PATIENCE);
        assert.ok(
          p.url().includes(encodeURIComponent(opened)),
          'the result opened is in the address'
        );
      }
      if (words) {
        await bar.fill(words);
        await p.keyboard.press('Escape');
      }
      // The list settled: what is loading of it has come.
      await p.waitForTimeout(1_500);
      await watchSearch(p);
      await act();
      await p.waitForTimeout(SETTLE_MS);
      const seen = await stopWatch(p);
      const broken = Object.keys(seen.broken);
      results.push({ what: `${kind}: ${what}`, broken });
      console.log(`${broken.length === 0 ? 'ok' : 'NOT'} ${kind}: ${what} ${JSON.stringify(seen)}`);
      if (probe) return;
      assert.deepEqual(broken, [], `${kind}: ${what}`);
      assert.ok(seen.scrollTop > 0 && seen.frames > 10, `${what}: nothing was watched`);
    };

    await keeps('a message sent', async () => {
      await say(p, `aye aye from ${name}`);
      await written(`aye aye from ${name}`).waitFor(PATIENCE);
    });
    await keeps('a second message, at the newest', () => say(p, `and again from ${name}`), {
      reopen: false,
    });
    await keeps('a message sent that the search finds', async () => {
      await say(p, `lantern relit in ${name}`);
      await written(`lantern relit in ${name}`).waitFor(PATIENCE);
    });
    await keeps(
      'a message sent with other words in the bar, not searched yet',
      () => say(p, `one more from ${name}`),
      { words: 'lantern oil' }
    );
    await keeps('a reply sent', async () => {
      await message(near).hover();
      await message(near).getByRole('button', { name: 'Reply', exact: true }).click();
      await p.getByRole('button', { name: 'Cancel reply' }).waitFor(PATIENCE);
      await p.keyboard.type(`holding course in ${name}`);
      await p.keyboard.press('Enter');
      await written(`holding course in ${name}`).waitFor(PATIENCE);
    });
    await keeps('a message edited', async () => {
      await message(near).hover();
      await message(near).getByRole('button', { name: 'Edit message' }).click();
      const editor = timeline.locator('[contenteditable="true"]');
      await editor.waitFor(PATIENCE);
      await editor.click();
      await p.keyboard.press('ControlOrMeta+A');
      await p.keyboard.type('steady, and edited');
      await p.keyboard.press('Enter');
      await message(near).getByText('(edited)').waitFor(PATIENCE);
    });
    await keeps('a reaction to the result opened', async () => {
      await friend.sendEvent(roomId, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: opened, key: '🎉' },
      });
      const chip = message(opened).locator('[data-reaction-key="🎉"]');
      await chip.waitFor(PATIENCE);
      await chip.click();
      await message(opened)
        .locator('[data-reaction-key="🎉"][aria-pressed="true"]')
        .waitFor(PATIENCE);
    });
    await keeps('a file sent', async () => {
      const chooser = p.waitForEvent('filechooser');
      await p.getByRole('button', { name: 'Attach' }).click();
      await (
        await chooser
      ).setFiles({ name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('calm seas') });
      await p.getByText('log.txt').first().waitFor(PATIENCE);
      await p.locator('[data-editable-name="RoomInput"]').click();
      await p.keyboard.press('Enter');
      await written('log.txt').waitFor(PATIENCE);
    });
    await keeps('messages from someone else', async () => {
      await friend.send(roomId, `land ahead of ${name}`);
      await friend.send(roomId, `lantern seen from ${name}`);
      await p.waitForTimeout(2_000);
    });
    await keeps('Jump to Latest', async () => {
      await p.getByText('Jump to Latest', { exact: true }).click(PATIENCE);
      await written(`land ahead of ${name}`).waitFor(PATIENCE);
    });
    await keeps('a reply that starts a thread', async () => {
      await message(near).hover();
      await message(near).getByRole('button', { name: 'Reply in thread' }).click();
      await p.getByRole('button', { name: 'Cancel reply' }).waitFor(PATIENCE);
      await p.keyboard.type(`below deck in ${name}`);
      await p.keyboard.press('Enter');
      await p.getByTestId('thread-header').waitFor(PATIENCE);
    });
    await keeps(
      'a message sent in the thread',
      async () => {
        await say(p, `still below in ${name}`);
        await written(`still below in ${name}`).waitFor(PATIENCE);
      },
      { reopen: false }
    );
    await keeps(
      'back from the thread',
      async () => {
        await p.getByRole('button', { name: 'Back to the room' }).click();
        await p.getByTestId('thread-header').waitFor({ state: 'detached', ...PATIENCE });
      },
      { reopen: false }
    );
    /* eslint-enable no-await-in-loop */
  }

  // Closing the search is still the user's: it stays closed after a send.
  await column.getByRole('button', { name: 'Close the search' }).first().click();
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await say(p, 'all quiet');
  await written('all quiet').waitFor(PATIENCE);
  assert.equal(await column.count(), 0, 'a search closed stays closed');
  assert.ok(!p.url().includes('term='), p.url());

  // The member list beside the room: a name looked for there stays, with the
  // same row found.
  const drawer = p.getByTestId('members-drawer');
  if ((await drawer.count()) === 0) {
    await p.getByRole('button', { name: 'Members', exact: true }).click();
  }
  await drawer.getByRole('button', { name: 'Find a member' }).click(PATIENCE);
  const finder = drawer.locator('input[name="members-drawer-search"]');
  const wanted = friend.userId.slice(1).split(':')[0];
  await finder.fill(wanted);
  const member = (userId) => drawer.locator(`[data-user-id="${userId}"]`);
  await member(me.userId).waitFor({ state: 'detached', ...PATIENCE });
  const foundMember = await member(friend.userId).elementHandle(PATIENCE);
  await say(p, 'calm again');
  await written('calm again').waitFor(PATIENCE);
  await friend.send(cabin, 'calm here too');
  await written('calm here too').waitFor(PATIENCE);
  await p.waitForTimeout(SETTLE_MS);
  assert.equal(await finder.inputValue(), wanted, 'the name looked for among the members');
  assert.ok(await foundMember.evaluate((element) => element.isConnected), 'the member found');
  assert.equal(await member(me.userId).count(), 0, 'the members stay searched');
  console.log('ok a member looked for stays found');
  await context.close();
  assert.deepEqual(errors, []);
};

try {
  await run().catch(async (error) => {
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (process.env.ROOM_TEST_SCREENSHOT && page) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => {});
    }
    console.error(`URL: ${page?.url()}`);
    console.error(`PAGE: ${text.slice(0, 1500)}`);
    throw error;
  });
  const failed = results.filter(({ broken }) => broken.length > 0);
  console.log(
    JSON.stringify({ browser: browserName, steps: results.length, failed: failed.length, errors })
  );
} finally {
  await browser.close();
}
