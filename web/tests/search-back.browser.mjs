// Drives the way back from a message opened in message search: a search,
// a result opened in its room, and Back to the search, which is to show the
// same results at the same place, without loading them again. Phone widths,
// a long list of several pages, encrypted and unencrypted search, filters, a
// result in a thread, Back twice and a reload in between. It needs what the
// `search` suite needs; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
/** With SEARCH_BACK_PROBE=1 the suite only reports what it sees. */
const probe = process.env.SEARCH_BACK_PROBE === '1';

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
const LONG = 210;
/** Messages that arrive in the encrypted room while the phone is signed in. */
const CIPHERS = 45;

const errors = [];
const findings = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const check = (ok, what, seen) => {
  findings.push({ ok, what, seen });
  console.log(`${ok ? 'ok' : 'NOT'} ${what} ${ok ? '' : JSON.stringify(seen)}`);
  if (!probe) assert.ok(ok, `${what}: ${JSON.stringify(seen)}`);
};

/** The scrolling container of the search results. */
const scrollerState = (p) =>
  p.evaluate(() => {
    const first = document.querySelector('[data-testid="search-result-group"]');
    let scroller = first?.parentElement ?? null;
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
      )
    ) {
      scroller = scroller.parentElement;
    }
    return { top: Math.round(scroller?.scrollTop ?? -1), height: scroller?.scrollHeight ?? 0 };
  });

const scrollResults = (p, to) =>
  p.evaluate((target) => {
    const first = document.querySelector('[data-testid="search-result-group"]');
    let scroller = first?.parentElement ?? null;
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
      )
    ) {
      scroller = scroller.parentElement;
    }
    if (scroller) scroller.scrollTop = target === 'end' ? scroller.scrollHeight : target;
  }, to);

/** Rows and their place, as the search shows them now. */
const shown = (p) =>
  p.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="search-result"]')];
    const inView = rows
      .filter((row) => {
        const box = row.getBoundingClientRect();
        return box.bottom > 0 && box.top < window.innerHeight;
      })
      .map((row) => row.getAttribute('data-event-id'));
    return {
      url: window.location.hash,
      rows: rows.length,
      inView,
      count: document.querySelector('[data-testid="search-result-count"]')?.textContent ?? null,
    };
  });

/** Where the row of `eventId` is on screen, from the top of the window. */
const rowTop = (p, eventId) =>
  p.evaluate((id) => {
    const row = document.querySelector(`[data-testid="search-result"][data-event-id="${id}"]`);
    return row ? Math.round(row.getBoundingClientRect().top) : null;
  }, eventId);

/**
 * Samples the search on every frame from now on: the frames without rows,
 * and those showing placeholders, tell a visible reload.
 */
const watchFrames = (p) =>
  p.evaluate(() => {
    const frames = [];
    const w = /** @type {any} */ (window);
    w.searchFrames = frames;
    w.searchFramesStop = false;
    const sample = () => {
      if (w.searchFramesStop) return;
      if (document.querySelector('[data-testid="room-title"]') === null || frames.length > 0) {
        frames.push({
          rows: document.querySelectorAll('[data-testid="search-result"]').length,
          search: !!document.querySelector('input[name="searchInput"]'),
        });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
const framesSeen = (p) =>
  p.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.searchFramesStop = true;
    return w.searchFrames ?? [];
  });

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await me.setAccountData('m.direct', {});
  const logbook = await me.createRoom({ name: 'Logbook', preset: 'public_chat' });
  await friend.join(logbook);
  for (let i = 1; i <= LONG; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await (i % 2 ? me : friend).send(logbook, `Dropped anchor at mooring ${i}`);
  }
  const harbor = await me.createRoom({ name: 'Harbor log', preset: 'public_chat' });
  await friend.join(harbor);
  const tide = await friend.send(harbor, 'The tide turns at noon');
  const threaded = await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: 'an anchor chain in the thread',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: tide,
      is_falling_back: true,
      'm.in_reply_to': { event_id: tide },
    },
  });
  await me.send(harbor, 'The harbor master has no anchor');
  const vault = await me.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await me.invite(vault, friend.userId);
  await friend.join(vault);

  const results = {};
  for (const form of ['phone-360', 'phone-412', 'desktop']) {
    const viewport =
      form === 'desktop'
        ? { width: 1280, height: 800 }
        : { width: form === 'phone-360' ? 360 : 412, height: 800 };
    // eslint-disable-next-line no-await-in-loop
    const context = await browser.newContext({
      viewport,
      isMobile: form !== 'desktop',
      hasTouch: form !== 'desktop',
    });
    // eslint-disable-next-line no-await-in-loop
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
    // eslint-disable-next-line no-await-in-loop
    page = await context.newPage();
    const p = page;
    // eslint-disable-next-line no-await-in-loop
    await keepLinkPreviewsOff(p);
    // A further sign-in of the account is asked to verify: not this suite's matter.
    // eslint-disable-next-line no-await-in-loop
    await goOnUnverified(p);
    p.on('pageerror', (error) => errors.push(error.message));
    // eslint-disable-next-line no-await-in-loop
    await p.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
    // eslint-disable-next-line no-await-in-loop
    await p.locator('input[name="usernameInput"]').fill(accounts[0].user);
    // eslint-disable-next-line no-await-in-loop
    await p.locator('input[name="passwordInput"]').fill(accounts[0].password);
    // eslint-disable-next-line no-await-in-loop
    await p.getByRole('button', { name: 'Sign In', exact: true }).click();
    // eslint-disable-next-line no-await-in-loop
    await p.locator(`[data-room-id="${logbook}"]`).first().waitFor(PATIENCE);
    // A further sign-in is asked to verify a moment after it opens: gone on
    // from before the steps, whose pages it would cover.
    if (form !== 'phone-360') {
      // eslint-disable-next-line no-await-in-loop
      await p
        .getByTestId('verify-later')
        .waitFor({ timeout: 20_000 })
        .then(() => continueForNow(p, PATIENCE))
        .catch(() => {});
    }
    if (form === 'phone-360') {
      // Indexed on this device as they arrive.
      for (let i = 1; i <= CIPHERS; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await friend.send(vault, `cipher note ${i}`);
      }
    }

    /**
     * Opens the search of the home list for `query`, asked again until it
     * shows a row saying `text`: the homeserver indexes what was sent in a
     * moment.
     */
    const openSearch = async (query, text) => {
      await p.goto(`${base}/#/home/search/?${query}`);
      // Enter sends what the field says: not the words of the search before.
      const term = new URLSearchParams(query).get('term');
      const field = p.locator('input[name="searchInput"]');
      await eventually(
        async () => (await field.inputValue({ timeout: 5_000 }).catch(() => undefined)) === term,
        PATIENCE
      );
      // The words may be the same as before: what else is asked is taken in first.
      await p.waitForTimeout(1_000);
      await eventually(
        async () => {
          const rows = p.getByTestId('search-result').filter({ hasText: text });
          if ((await rows.count()) > 0) return true;
          await field.press('Enter').catch(() => {});
          await p.waitForTimeout(2_000);
          return false;
        },
        { timeout: 120_000 }
      );
    };

    /**
     * Opens the result `eventId`, waits for its room, goes back (after a
     * reload of the room with `reload`), and checks the search is as it was:
     * from memory to the pixel, without a frame without its rows; after a
     * reload, read again, with the opened result on screen.
     */
    const roundTrip = async (what, eventId, { reload = false, encrypted = false } = {}) => {
      const row = p.locator(`[data-testid="search-result"][data-event-id="${eventId}"]`);
      await row.scrollIntoViewIfNeeded();
      // Until the rows drawn last are measured and the row holds still.
      let last = await rowTop(p, eventId);
      for (let still = 0, i = 0; still < 3 && i < 25; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await p.waitForTimeout(200);
        // eslint-disable-next-line no-await-in-loop
        const now = await rowTop(p, eventId);
        still = now === last ? still + 1 : 0;
        last = now;
      }
      const before = {
        ...(await shown(p)),
        scroll: await scrollerState(p),
        row: await rowTop(p, eventId),
      };
      // Pressed where it is: a click by the driver would scroll it first.
      await row.evaluate((element) =>
        [...element.querySelectorAll('button')]
          .find((button) => button.innerText.trim() === 'Open')
          ?.click()
      );
      await p.getByTestId('room-title').waitFor(PATIENCE);
      // An encrypted room asks once about link previews, in a dialog that Back
      // would close first: answered here, as the user would.
      if (encrypted) {
        await p
          .getByText('Show link previews here?', { exact: true })
          .waitFor({ timeout: 5_000 })
          .then(
            () => waitForLinkPreviewsOff(p, PATIENCE),
            () => {}
          );
      }
      const roomUrl = await p.evaluate(() => window.location.hash);
      await p.waitForTimeout(800);
      if (reload) {
        await p.reload();
        await p.getByTestId('room-title').waitFor(PATIENCE);
      }
      await watchFrames(p);
      await p.goBack();
      await p.locator('input[name="searchInput"]').waitFor(PATIENCE);
      // After a reload the search reads its pages again, up to the result.
      if (reload) {
        await eventually(async () => (await shown(p)).inView.includes(eventId), {
          timeout: 60_000,
        }).catch(() => {});
      }
      await p.waitForTimeout(2_000);
      const frames = await framesSeen(p);
      const inputFocused = await p.evaluate(
        () => document.activeElement === document.querySelector('input[name="searchInput"]')
      );
      const after = {
        ...(await shown(p)),
        scroll: await scrollerState(p),
        row: await rowTop(p, eventId),
      };
      const flash = frames.filter((f) => f.search && f.rows === 0).length;
      const sameSearch = (url) => url.replace(/[&?]at=[^&]*/, '');
      const seen = {
        form,
        what,
        before: { url: before.url, rows: before.rows, top: before.scroll.top, count: before.count },
        after: { url: after.url, rows: after.rows, top: after.scroll.top, count: after.count },
        openedInView: after.inView.includes(eventId),
        inputFocused,
        row: { before: before.row, after: after.row },
        framesWithoutRows: flash,
        frames: frames.length,
      };
      results[`${form} ${what}`] = seen;
      check(sameSearch(after.url) === sameSearch(before.url), `${form} ${what}: same search`, seen);
      check(!inputFocused, `${form} ${what}: search box stays unfocused on Back`, seen);
      check(after.inView.includes(eventId), `${form} ${what}: opened result on screen`, seen);
      if (!reload) {
        check(flash === 0, `${form} ${what}: no frame without results`, seen);
        // The list goes on loading at its end as it would have: nothing it
        // showed goes.
        const number = (count) => Number.parseInt(count ?? '0', 10);
        check(
          number(after.count) >= number(before.count),
          `${form} ${what}: no results lost`,
          seen
        );
        // Where the opened row is on screen: the place as the eye sees it.
        check(
          before.row !== null && after.row !== null && Math.abs(after.row - before.row) < 4,
          `${form} ${what}: same place`,
          seen
        );
      }
      // Forward goes to the message again, and Back to the search.
      await p.goForward();
      await p.getByTestId('room-title').waitFor(PATIENCE);
      const forward = await p.evaluate(() => window.location.hash);
      check(forward === roomUrl, `${form} ${what}: Forward to the message`, { forward, roomUrl });
      await p.goBack();
      await p.locator('input[name="searchInput"]').waitFor(PATIENCE);
      await eventually(async () => (await shown(p)).inView.includes(eventId), {
        timeout: 30_000,
      }).catch(() => {});
      const again = { ...(await shown(p)), scroll: await scrollerState(p) };
      check(again.inView.includes(eventId), `${form} ${what}: Back again after Forward`, {
        rows: again.rows,
        top: again.scroll.top,
        count: again.count,
      });
      return seen;
    };

    /** Scrolls the results down until `rows` are loaded. */
    const loadRows = async (rows) => {
      let loaded = 0;
      for (let i = 0; i < 15 && loaded < rows; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await scrollResults(p, 'end');
        // eslint-disable-next-line no-await-in-loop
        await p.waitForTimeout(1_200);
        // eslint-disable-next-line no-await-in-loop
        loaded = Number.parseInt((await shown(p)).count ?? '0', 10);
      }
      return loaded;
    };
    /** A row in the middle of those drawn, `shift` rows further down. */
    const middle = (ids, shift = 0) =>
      ids[Math.min(ids.length - 1, Math.floor(ids.length / 2) + shift)];
    const rowIds = () =>
      p
        .locator('[data-testid="search-result"]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-event-id')));

    // A long list: several pages loaded, a result far down.
    await openSearch('term=anchor', 'Dropped anchor at mooring');
    await loadRows(80);
    await roundTrip('far down a long list', middle(await rowIds()));
    // A second result from the same place.
    await roundTrip('second result', middle(await rowIds(), 1));
    // A reload while in the room: the search comes back from its address.
    await roundTrip('reload in the room', middle(await rowIds(), 2), { reload: true });
    // A reload of the search itself, scrolled far down: the same place.
    {
      await loadRows(60);
      await scrollResults(p, 'end');
      await p.waitForTimeout(400);
      const ids = await rowIds();
      const target = p.locator(`[data-testid="search-result"][data-event-id="${ids.at(-8)}"]`);
      await target.scrollIntoViewIfNeeded();
      await target.evaluate((row) => row.scrollIntoView({ block: 'start' }));
      // Scrolling has stopped: the place is in the address.
      await p.waitForTimeout(1_500);
      const topBefore = (await shown(p)).inView[0];
      const url = await p.evaluate(() => window.location.hash);
      await p.reload();
      await p.locator('input[name="searchInput"]').waitFor(PATIENCE);
      await eventually(async () => (await shown(p)).inView.includes(topBefore), {
        timeout: 60_000,
      }).catch(() => {});
      const after = await shown(p);
      const seen = { url, topBefore, inView: after.inView.slice(0, 3) };
      results[`${form} reload of the search`] = seen;
      check(url.includes('at='), `${form} reload of the search: place in the address`, seen);
      check(
        after.inView.slice(0, 2).includes(topBefore),
        `${form} reload of the search: same place`,
        seen
      );
      // Reloaded again at that place, the search is changed before it got
      // there: the changed search starts at its top, not at the old place.
      await p.reload();
      const input = p.locator('input[name="searchInput"]');
      await input.waitFor(PATIENCE);
      await input.fill('mooring');
      await input.press('Enter');
      await p.getByTestId('search-result').first().waitFor(PATIENCE);
      await p.waitForTimeout(3_000);
      const changed = { ...(await shown(p)), scroll: await scrollerState(p) };
      check(
        !changed.url.includes('at=') &&
          changed.scroll.top < 50 &&
          !changed.inView.includes(topBefore),
        `${form} changed while restoring: at its top`,
        { url: changed.url, top: changed.scroll.top, count: changed.count }
      );
      await p.goBack();
      await input.waitFor(PATIENCE);
    }
    if (form === 'phone-360') {
      // A result in a thread, opened from a search with a room filter.
      await openSearch(`term=anchor&rooms=${encodeURIComponent(harbor)}`, 'anchor chain');
      // Until then the results of every room, searched before, stay.
      await eventually(async () => (await shown(p)).count === '2 results', PATIENCE);
      await roundTrip('thread result, room filter', threaded);
      // Encrypted search, from this device's index.
      await openSearch('mode=encrypted&term=cipher', 'cipher note');
      await eventually(async () => (await shown(p)).count === `${CIPHERS} results`, {
        timeout: 60_000,
      }).catch(() => loadRows(CIPHERS));
      await loadRows(CIPHERS);
      // The index takes the messages in as they arrive: asked again until it has a few.
      await eventually(
        async () => {
          if ((await rowIds()).length >= 2) return true;
          await p.locator('input[name="searchInput"]').press('Enter');
          await p.waitForTimeout(2_000);
          return false;
        },
        { timeout: 90_000 }
      );
      await roundTrip('encrypted, far down', (await rowIds()).at(-2), { encrypted: true });
    }
    // eslint-disable-next-line no-await-in-loop
    await context.close();
  }
  console.log(JSON.stringify(results, null, 1));
};

try {
  await run().catch(async (error) => {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    console.error(['URL', page?.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    throw error;
  });
  const failed = findings.filter((f) => !f.ok).map((f) => f.what);
  console.log(JSON.stringify({ browser: browserName, failed, errors }));
} finally {
  await browser.close();
}
