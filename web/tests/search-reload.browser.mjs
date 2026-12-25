// Reloads the real app while its search index fetches a large room's
// history, against a real homeserver: at a page of history on its way, at
// moments the suite does not choose, during the start, twice in quick
// succession, and once the history is complete. What the index held of the
// room is never lost: after every reload it holds at least as many messages
// as before, and fetching goes on from where it was, to the start of the
// room. It needs what the `app` suite needs; see the README.
// `SEARCH_RELOAD_MESSAGES` sets the size of the room (by default 3000).

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  eventually,
  keepLinkPreviewsOff,
  signInPrompt,
} from './support/homeserver.mjs';
import { asksForHistory } from './support/searchHistory.mjs';
import { syncGate } from './support/syncGate.mjs';
import { openRoomSettings } from './support/openSettings.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const TOTAL = Number(process.env.SEARCH_RELOAD_MESSAGES ?? 3000);
/** The fewest events a page of history asks for. */
const PAGE_SIZE = 100;
/** How long the homeserver takes over each page of history the index asks for. */
const PAGE_MS = 1_000;

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const PATIENCE = { timeout: 60_000 };
/** Long enough for the whole room's history. */
const HISTORY_PATIENCE = {
  timeout: Math.max(600_000, Math.ceil(TOTAL / PAGE_SIZE) * PAGE_MS * 2),
};

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
/** @type {Awaited<ReturnType<typeof syncGate>> | undefined} */
let gate;

const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Sends `count` messages, some at a time, waiting out a rate limit. */
const fill = async (sender, roomId, count) => {
  const sendOne = async (n) => {
    for (;;) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await sender.send(roomId, `Logbook entry ${n}`);
      } catch (error) {
        if (!String(error).includes('M_LIMIT_EXCEEDED')) throw error;
        // eslint-disable-next-line no-await-in-loop
        await pause(500);
      }
    }
  };
  for (let n = 1; n <= count; n += 25) {
    const batch = [];
    for (let k = n; k < Math.min(n + 25, count + 1); k += 1) batch.push(sendOne(k));
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(batch);
  }
};

const BROKEN_OFF = /error loading dynamically imported module|Importing a module script failed/i;

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  // An encrypted room, as the index is for those, with a long history from
  // before this device signs in.
  const log = await outside.createRoom({
    name: 'Logbook',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const started = Date.now();
  await fill(outside, log, TOTAL);
  console.log(`Sent ${TOTAL} messages in ${Math.round((Date.now() - started) / 1000)} s`);

  // Each page of the index's history takes a while, as on a slow
  // homeserver, so that every reload below comes while history is fetched;
  // one can be held at the homeserver until the page that asked is gone.
  let holdNext = false;
  let held = false;
  /** @type {() => void} */
  let releaseHeld = () => {};
  gate = await syncGate(homeserver, {
    waitForRequest: (method, url) => {
      if (!asksForHistory(method, url, log)) return undefined;
      if (!holdNext) return pause(PAGE_MS);
      holdNext = false;
      held = true;
      return new Promise((resolve) => {
        releaseHeld = () => resolve(undefined);
      });
    },
  });

  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [gate.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  page = await context.newPage();
  await keepLinkPreviewsOff(page);
  // The sign-in asks to verify this device; this suite is not about it.
  await page.addLocatorHandler(signInPrompt(page), () => continueForNow(page, PATIENCE));
  // Firefox and WebKit call it an error of the page when a reload breaks off
  // a module.
  let reloading = false;
  page.on('pageerror', ({ message }) => {
    if (reloading && BROKEN_OFF.test(message)) return;
    errors.push(message);
  });
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${base}/#/login/${encodeURIComponent(gate.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const roomRow = page.locator(`[data-room-id="${log}"]:not([data-testid])`);
  await roomRow.waitFor(PATIENCE);

  /** What the room's settings say of its index. They stay open over a reload. */
  const status = () => page.getByText(/^[\d,]+ messages\b/).first();
  const openIndex = async () => {
    if (page.url().includes('settings=')) return;
    await roomRow.getByText('Logbook', { exact: true }).click(PATIENCE);
    await page.getByTestId('room-title').getByText('Logbook', { exact: true }).waitFor(PATIENCE);
    await openRoomSettings(page, 'Media & Search', PATIENCE);
  };
  /** The count the room's settings show, once they show one. */
  const count = async () => {
    await openIndex();
    await status().waitFor(PATIENCE);
    const text = (await status().textContent()) ?? '';
    return { messages: Number(/^[\d,]+/.exec(text)?.[0].replaceAll(',', '')), text };
  };
  /** Reads the count for a while, and checks it never goes down. */
  const watch = async (from, what, ms = 4_000) => {
    let last = from;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // eslint-disable-next-line no-await-in-loop
      const now = await count();
      assert.ok(
        now.messages >= last.messages,
        `${what}: the room's index went from "${last.text}" to "${now.text}"`
      );
      last = now;
      // eslint-disable-next-line no-await-in-loop
      await pause(250);
    }
    return last;
  };
  const reload = async () => {
    // A reload asked for while the last one is still under way can find
    // no page to reload for a moment, or break that one off.
    reloading = true;
    await eventually(
      () =>
        page.reload().then(
          () => true,
          (error) => {
            if (!/Not attached to an active page|Frame load interrupted/.test(String(error))) {
              throw error;
            }
            return false;
          }
        ),
      PATIENCE
    );
    reloading = false;
    // A reload while a page was held: that page's answer goes nowhere.
    if (held) {
      held = false;
      releaseHeld();
    }
  };

  // Backfetching on, as the user sets it.
  await openIndex();
  await page.getByRole('button', { name: 'Fetch older messages for the index' }).click();
  await page.getByText(/^[\d,]+ messages\b.*\. Fetching older messages…$/).waitFor(PATIENCE);
  let last = await count();
  await eventually(async () => {
    last = await count();
    return last.messages >= Math.min(1000, TOTAL / 3);
  }, HISTORY_PATIENCE);

  const moments = [];
  /** Reloads at `what`, then checks the index kept the room. */
  const check = async (what, before) => {
    const after = await count();
    console.log(`${what}: ${before.text} -> ${after.text}`);
    moments.push({ what, before: before.messages, after: after.messages });
    assert.ok(
      after.messages >= before.messages,
      `${what}: the room's index went from "${before.text}" to "${after.text}"`
    );
    return watch(after, what);
  };

  // 1. A page of history on its way to the index.
  holdNext = true;
  await eventually(() => held, PATIENCE);
  // The settings can still be rendering the preceding page's count.
  last = await watch(await count(), 'before the live sync');
  // A sync can write a new event and its deletion while the independent
  // history request is held. Neither sync should advance that request.
  const concurrent = await outside.send(log, 'An entry added while a history page is held');
  await eventually(async () => (await count()).messages === last.messages + 1, PATIENCE);
  await outside.put(
    `/rooms/${encodeURIComponent(log)}/redact/${encodeURIComponent(concurrent)}/concurrent-sync`,
    {}
  );
  await eventually(async () => (await count()).messages === last.messages, PATIENCE);
  console.log('a live message and its deletion applied while the history response was held');
  await reload();
  last = await check('a page on its way', last);

  // 2. Moments the suite does not choose, while history is fetched.
  for (let k = 0; k < 3; k += 1) {
    // eslint-disable-next-line no-await-in-loop
    await pause(700 + 900 * k);
    // eslint-disable-next-line no-await-in-loop
    last = await count();
    // eslint-disable-next-line no-await-in-loop
    await reload();
    // eslint-disable-next-line no-await-in-loop
    last = await check(`while fetching (${k + 1})`, last);
  }

  // 3. During the start: again as soon as the app is up, before the index
  // answers anything.
  last = await count();
  await reload();
  await page.locator('#root').waitFor(PATIENCE);
  await pause(300);
  await reload();
  last = await check('during the start', last);

  // 4. Twice in quick succession.
  last = await count();
  reloading = true;
  await page.reload({ waitUntil: 'commit' });
  await reload();
  last = await check('twice quickly', last);

  // Fetching goes on from where it was, to the start of the room, and
  // counts each message once.
  await page
    .getByText(/^[\d,]+ messages\b.*\. Finished fetching message history\.$/)
    .waitFor(HISTORY_PATIENCE)
    .catch(async () => {
      throw new Error(`history never completed: ${(await count()).text}`);
    });
  last = await count();
  assert.equal(last.messages, TOTAL, last.text);

  // 5. Once it is complete.
  await reload();
  last = await check('history complete', last);
  assert.equal(last.messages, TOTAL, last.text);
  // What the sync skipped meanwhile is looked at first, a page every few seconds.
  await eventually(
    async () => (await count()).text.endsWith('Finished fetching message history.'),
    PATIENCE
  );
  assert.equal((await count()).messages, TOTAL, 'nothing is counted twice');

  assert.deepEqual(errors, []);
  return moments;
};

try {
  let moments;
  try {
    moments = await run();
  } catch (error) {
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, messages: TOTAL, moments }));
} finally {
  gate?.close();
  await browser.close();
}
