// Drives the search of encrypted rooms in the real app against a real
// homeserver. The homeserver cannot read those rooms, so each device keeps an
// index of its own: what arrives is indexed as it comes, and the history of
// a room once the room is picked for it. Two browsers are two devices of one
// account. It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { loadedResults, scrollResultsToEnd } from './support/searchResults.mjs';
import { device, eventually, keepLinkPreviewsOff, say } from './support/homeserver.mjs';
import { syncGate } from './support/syncGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
const pages = [];
/** Downloads of the search index worker's script and code, held for a slow connection. */
const slowIndexDownloads = { script: 0, code: 0 };
/** Longer than a worker that runs may go without a word. */
const SLOW_DOWNLOAD_MS = 14_000;

const pauseRequest = () => {
  /** @type {() => void} */
  let release = () => {};
  /** @type {Promise<void>} */
  const wait = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return { wait, release };
};

const trackedPage = async (context) => {
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);
  return page;
};

/**
 * Holds each download of the search index worker's script, and then of
 * its code, as a slow connection would, counting them.
 */
const slowIndexDownloadsIn = async (context) => {
  const hold = (kind) => async (route) => {
    slowIndexDownloads[kind] += 1;
    await new Promise((resolve) => {
      setTimeout(resolve, SLOW_DOWNLOAD_MS);
    });
    await route.continue();
  };
  await context.route(
    (url) => /\/indexWorker(?:-[^/]+)?\.(?:ts|js)$/.test(url.pathname),
    hold('script')
  );
  await context.route(
    (url) => /\/dirac_index_web_bg(?:-[^/]+)?\.wasm$/.test(url.pathname),
    hold('code')
  );
};

/** A browser of its own: to the homeserver, another device of the account. */
const newDevice = async (server = homeserver, slowIndex = false) => {
  const context = await browser.newContext();
  if (slowIndex) await slowIndexDownloadsIn(context);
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
  const page = await trackedPage(context);
  await page.goto(`${base}/#/login/${encodeURIComponent(server)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

let indexState = 'available';
/** @type {Awaited<ReturnType<typeof syncGate>> | undefined} */
let gate;

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  // The account has a name: the device's index keeps none, and a result is
  // named from the room's stored state.
  await outside.put(`/profile/${encodeURIComponent(outside.userId)}/displayname`, {
    displayname: 'Ines Varga',
  });
  const vault = await outside.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  // Give the encrypted room several pages of history before either device signs in.
  const archivedMessages = 220;
  for (let i = 0; i < archivedMessages; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await outside.send(vault, `Archived note ${i + 1}`);
  }
  const openVault = async (page) => {
    // The room's row in the list: a search result names the room too.
    await page
      .locator(`[data-room-id="${vault}"]:not([data-testid])`)
      .getByText('Vault', { exact: true })
      .click();
    await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  };
  const results = (page) =>
    page
      .locator(`[data-testid="search-result-group"][data-room-id="${vault}"]`)
      .getByTestId('search-result');
  /** Opens the search (encrypted and other rooms in one list) and asks for a term. */
  const openSearch = async (page, term) => {
    await page.getByTestId('home-message-search').click();
    const input = page.locator('input[name="searchInput"]');
    await input.fill(term);
    await input.press('Enter');
  };
  // The index is filled in the background: the search is asked again until
  // it has what is expected.
  const eventuallyFinds = (page, count) =>
    eventually(async () => {
      await page.locator('input[name="searchInput"]').press('Enter');
      await page.waitForTimeout(500);
      return (await results(page).count()) === count;
    }, PATIENCE);

  let holdBackfetch = false;
  let backfetchRequested = false;
  let redactionRequested = false;
  let history = pauseRequest();
  const redaction = pauseRequest();
  const roomPath = `/rooms/${vault}/`;
  gate = await syncGate(homeserver, {
    waitForRequest: (method, url) => {
      const path = decodeURIComponent(url.pathname);
      if (
        holdBackfetch &&
        method === 'GET' &&
        path.endsWith(`${roomPath}messages`) &&
        url.searchParams.get('limit') === '100'
      ) {
        backfetchRequested = true;
        return history.wait;
      }
      if (method === 'PUT' && path.includes(`${roomPath}redact/`)) {
        redactionRequested = true;
        return redaction.wait;
      }
      return undefined;
    },
  });

  // The first device gives the account its recovery, and writes in an
  // encrypted room. Its connection is slow: its search index starts all the
  // same, and downloads what it needs once.
  const first = await newDevice(gate.url, true);
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await first.getByTestId('recovery-tab').click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByText('Show', { exact: true }).click(PATIENCE);
  const recoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
  // The dialog goes on once the key is saved or copied.
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await openVault(first);
  const timeline = first.getByTestId('timeline');
  // eslint-disable-next-line no-restricted-syntax
  for (const text of [
    'The lantern oil is in the vault',
    'A rope for the mast',
    'Trim the lantern wick',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await say(first, text);
    // eslint-disable-next-line no-await-in-loop
    await timeline.getByText(text, { exact: true }).waitFor(PATIENCE);
  }
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);

  // The index needs a private file system from the browser. Where there is
  // none, the search says so, and there is nothing more to try.
  await first.getByTestId('home-message-search').click();
  await first.locator('input[name="searchInput"]').waitFor(PATIENCE);
  const available = await first
    .getByText(
      /Encrypted search is unavailable in this window because Dirac cannot access the private storage/
    )
    .waitFor({ timeout: 10_000 })
    .then(
      () => false,
      () => true
    );
  if (!available) {
    indexState = 'unavailable';
    assert.deepEqual(errors, []);
    return;
  }

  // What it wrote was indexed as it came back with the sync: the search of
  // encrypted rooms finds it, with the match marked.
  await openSearch(first, 'lantern');
  await eventuallyFinds(first, 2);
  assert.deepEqual(
    slowIndexDownloads,
    { script: 1, code: 1 },
    'the slow search index worker was started once'
  );
  await results(first).first().getByText('lantern', { exact: true }).waitFor();
  assert.match(await results(first).nth(0).innerText(), /lantern/);
  assert.match(await results(first).nth(0).innerText(), /Ines Varga/);

  // Open the index in a second tab of the same sign-in. Hold a real
  // redaction in flight so that search withholds the room while several
  // history pages update its index.
  await openVault(first);
  const settings = await trackedPage(first.context());
  await settings.goto(first.url());
  await settings.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  const button = (name) => settings.getByRole('button', { name, exact: true });
  await button('More options').click();
  await button('Room Settings').click();
  await button('Search Index').click();
  const backfetch = settings.getByRole('switch');
  await settings.getByText(/^3 messages indexed$/).waitFor(PATIENCE);
  const samples = await settings
    .getByText('Index Status', { exact: true })
    .evaluateHandle((label) => {
      const section = label.parentElement;
      const page = section.parentElement;
      const readings = [];
      let enabled = false;
      const sample = () => {
        const checked = page.querySelector('[role="switch"]')?.getAttribute('aria-checked');
        if (checked === 'true') enabled = true;
        if (!enabled) return;
        const status = section.children[1]?.textContent?.trim() ?? '';
        const previous = readings.at(-1);
        if (previous?.status !== status || previous?.checked !== checked) {
          readings.push({ status, checked });
        }
      };
      const observer = new MutationObserver(sample);
      observer.observe(page, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-checked'],
      });
      return { readings, observer };
    });
  holdBackfetch = true;
  await backfetch.click();
  await eventually(() => backfetchRequested, PATIENCE);
  await settings.getByText(/^3 messages indexed \(fetching history\)$/).waitFor(PATIENCE);
  const rope = timeline.locator('[data-item-id]').filter({ hasText: 'A rope for the mast' });
  await rope.hover({ position: { x: 40, y: 4 } });
  await rope.getByRole('button', { name: 'Message options' }).click();
  await first.getByRole('button', { name: 'Delete', exact: true }).click();
  await first.locator('form').getByRole('button', { name: 'Delete', exact: true }).click();
  await eventually(() => redactionRequested, PATIENCE);
  history.release();
  // Keep the redaction in flight through the history updates, or until a
  // faulty snapshot already made the room disappear.
  await settings
    .getByText(/^(Not indexed yet|\d+ messages indexed \(history complete\))$/)
    .waitFor(PATIENCE);
  redaction.release();
  await settings
    .getByText(`${archivedMessages + 2} messages indexed (history complete)`, { exact: true })
    .waitFor(PATIENCE);
  const readings = await samples.evaluate(({ observer, readings: values }) => {
    observer.disconnect();
    return values;
  });
  await samples.dispose();
  assert.ok(
    readings.some(({ status }) => /fetching history/.test(status)),
    JSON.stringify(readings)
  );
  assert.deepEqual(
    readings.filter(
      ({ status, checked }) => !/^[1-9]\d* messages indexed/.test(status) || checked !== 'true'
    ),
    [],
    JSON.stringify(readings)
  );
  console.log(`Sampled ${readings.length} room index states during backfetch`);
  await settings.close();

  // The count is the rows loaded, with a plus while more pages can load: it
  // never goes down, and once the last page is in it is the rows on screen.
  const counts = await first.evaluateHandle(() => {
    const seen = [];
    const sample = () => {
      const text = document.querySelector('[data-testid="search-result-count"]')?.textContent;
      const rows = document.querySelectorAll('[data-testid="search-result"]').length;
      const last = seen.at(-1);
      if (text && (last?.text !== text || last?.rows !== rows)) seen.push({ text, rows });
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return { seen, observer };
  });
  await openSearch(first, 'archived');
  // Eleven pages, each loaded as the list is scrolled to its end.
  await eventually(
    async () => {
      await scrollResultsToEnd(first);
      return (
        (await first.getByTestId('search-result-count').textContent()) ===
        `${archivedMessages} results`
      );
    },
    { timeout: 240_000, every: 500 }
  );
  assert.equal((await loadedResults(first)).length, archivedMessages);
  const seenCounts = await counts.evaluate(({ seen, observer }) => {
    observer.disconnect();
    return seen;
  });
  await counts.dispose();
  let before = 0;
  seenCounts.forEach(({ text, rows }) => {
    // Before any row the line says "Searching…": no count yet.
    if (text === 'Searching…') return;
    const shown = Number.parseInt(text, 10);
    assert.ok(shown >= before, `the count went down: ${JSON.stringify(seenCounts)}`);
    before = shown;
    // The list draws only the groups near the screen: never more rows
    // than the count, which counts every row loaded.
    assert.match(text, /^\d+(\+ results| results?)$/);
    assert.ok(shown >= rows, `more rows than the count: ${JSON.stringify(seenCounts)}`);
  });
  assert.ok(
    seenCounts.some(({ text }) => text.includes('+')),
    `no count said more could load: ${JSON.stringify(seenCounts)}`
  );

  // A second device opens the account's recovery from the prompt its
  // sign-in opens. Its index starts empty: the messages were sent before it
  // existed. Its first sync brings them too, and once it is verified their
  // keys come from the backup, but they are the room's history all the same.
  const second = await newDevice(gate.url);
  const verify = second.getByTestId('recovery-dialog');
  await verify.getByTestId('verify-later').waitFor(PATIENCE);
  await verify.locator('input[name="keyInput"]').fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await verify.getByRole('button', { name: 'Done', exact: true }).click();
  await verify.waitFor({ state: 'detached', ...PATIENCE });
  await second.locator(`[data-room-id="${vault}"]`).waitFor(PATIENCE);
  await openSearch(second, 'lantern');
  await second.getByText(/encrypted rooms? (is|are) not indexed on this device/).waitFor(PATIENCE);
  // Asked again a while later, so that what was indexed meanwhile shows.
  await second.waitForTimeout(2000);
  await second.locator('input[name="searchInput"]').press('Enter');
  await second.waitForTimeout(1000);
  assert.equal(await results(second).count(), 0);
  // Nothing is fetched for the room: the answer is final.
  await second.getByText('Nothing matched', { exact: false }).waitFor(PATIENCE);

  // The room is picked for indexing in the settings, and its history is
  // fetched, decrypted with the keys from the backup, and indexed. While its
  // first page is held, a search that finds nothing does not say so as if
  // it were final, and the results replace that without a final "No
  // results found" in between.
  history = pauseRequest();
  backfetchRequested = false;
  holdBackfetch = true;
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Search', exact: true }).click();
  await second.getByText('Index a Room', { exact: true }).click(PATIENCE);
  const picker = second.getByTestId('index-room-picker');
  await picker.locator(`[data-room-id="${vault}"]`).click(PATIENCE);
  await picker.waitFor({ state: 'detached', ...PATIENCE });
  await second.getByText('Vault', { exact: true }).first().waitFor(PATIENCE);
  await second.keyboard.press('Escape');
  await eventually(() => backfetchRequested, PATIENCE);
  // The search open since before the pick says so by itself, without being
  // asked again.
  const noResults = second.getByTestId('search-no-results');
  await eventually(
    async () => (await noResults.textContent().catch(() => ''))?.startsWith('No results so far'),
    PATIENCE
  );
  assert.equal(
    await noResults.textContent(),
    'No results so far for "lantern". Dirac is still fetching older messages, and more results can appear.'
  );
  await second.getByText('No results', { exact: true }).waitFor({ state: 'detached' });
  const said = await second.evaluateHandle(() => {
    const seen = [];
    const observer = new MutationObserver(() => {
      const text = document.querySelector('[data-testid="search-no-results"]')?.textContent;
      if (text && seen.at(-1) !== text) seen.push(text);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return { seen, observer };
  });
  holdBackfetch = false;
  history.release();
  // Without asking again: the search reads the index again as it fills.
  await eventually(async () => (await results(second).count()) === 2, PATIENCE);
  await second.getByText('2 results', { exact: true }).waitFor(PATIENCE);
  const saidTexts = await said.evaluate(({ seen, observer }) => {
    observer.disconnect();
    return seen;
  });
  await said.dispose();
  assert.deepEqual(
    saidTexts.filter((text) => !text.startsWith('No results so far')),
    [],
    JSON.stringify(saidTexts)
  );
  await eventuallyFinds(second, 2);

  // A message that arrives now is indexed on both devices.
  await openVault(first);
  await say(first, 'Another lantern for the pier');
  await first.getByTestId('timeline').getByText('Another lantern for the pier').waitFor(PATIENCE);
  await eventuallyFinds(second, 3);
  await openSearch(first, 'lantern');
  await eventuallyFinds(first, 3);

  // A result opens the room at the message.
  await results(second)
    .filter({ hasText: 'Trim the lantern wick' })
    .getByText('Open', { exact: true })
    .click();
  await second.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  await second.getByTestId('timeline').getByText('Trim the lantern wick').waitFor(PATIENCE);

  // A message deleted on one device leaves the results the other shows,
  // without searching again.
  const doomed = second
    .getByTestId('timeline')
    .locator('[data-item-id]')
    .filter({ hasText: 'Another lantern for the pier' });
  await doomed.waitFor(PATIENCE);
  // The newest message: its lower part lies under the timeline's floating bar.
  await doomed.hover({ position: { x: 40, y: 4 } });
  await doomed.getByRole('button', { name: 'Message options' }).click();
  await second.getByRole('button', { name: 'Delete', exact: true }).click();
  await second.locator('form').getByRole('button', { name: 'Delete', exact: true }).click();
  await doomed.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await results(first).count()) === 2, PATIENCE);
  assert.equal(await results(first).filter({ hasText: 'Another lantern' }).count(), 0);
  assert.deepEqual(errors, []);

  // The suite breaks the index's worker through what only a development
  // build gives it.
  if (!(await second.evaluate(() => globalThis.diracIndexWorkers !== undefined))) return;

  // An index that cannot be started is kept, and the search says so: it
  // names a reload, never a reset, and comes back by itself with what the
  // index had once a worker starts.
  await openSearch(second, 'lantern');
  await eventuallyFinds(second, 2);
  await second.evaluate(() => {
    globalThis.diracIndexBreakOnStart = true;
    globalThis.diracIndexWorkers.forEach((worker) => worker.postMessage({ t: 'crash' }));
  });
  await second
    .getByText(
      'Encrypted search is unavailable in this window right now: Dirac could not start the search index. Your index is kept. Reload Dirac to try again.',
      { exact: true }
    )
    .waitFor(PATIENCE);
  assert.equal(await second.getByText(/reset the index/i).count(), 0);
  // The search box stays: rooms that are not encrypted are searched in the
  // same list, by the homeserver.
  assert.equal(await second.locator('input[name="searchInput"]').count(), 1);
  await second.evaluate(() => {
    globalThis.diracIndexBreakOnStart = false;
  });
  await second.locator('input[name="searchInput"]').waitFor(PATIENCE);
  await eventuallyFinds(second, 2);
  indexState = 'recovered';

  // An index whose file this login's key does not open cannot be read,
  // however often it is tried: the search says so and names the reset. The
  // reset, in the settings, starts a new index, which knows no room to
  // fetch the history of until one is picked again.
  await second.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open('dirac-app', 1);
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const database = opening.result;
          const transaction = database.transaction('values', 'readwrite');
          const values = transaction.objectStore('values');
          const keys = values.getAllKeys();
          keys.onsuccess = () => {
            const names = keys.result.filter(
              (name) => typeof name === 'string' && name.startsWith('search-key/')
            );
            if (names.length !== 1) transaction.abort();
            else values.put(crypto.getRandomValues(new Uint8Array(32)), names[0]);
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(undefined);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error ?? new Error('not one index key'));
          };
        };
      })
  );
  await second.reload();
  await second
    .getByText(
      /^Dirac could not read the search index for encrypted rooms\. Reload Dirac to try again\. If this message stays, reset the index under Settings > Search;/
    )
    .waitFor(PATIENCE);
  assert.equal(await second.getByText(/Your index is kept/).count(), 0);
  // It stays so: longer than a worker may go without a word.
  await second.waitForTimeout(13_000);
  await second.getByText(/^Dirac could not read the search index for encrypted rooms\./).waitFor();
  await second.getByRole('button', { name: 'Open Search Settings', exact: true }).click();
  await second.getByText('The Search Index Cannot Be Opened', { exact: true }).waitFor(PATIENCE);
  await second.getByRole('button', { name: 'Delete and Make Again', exact: true }).click();
  await second
    .getByText('The Search Index Cannot Be Opened', { exact: true })
    .waitFor({ state: 'detached', ...PATIENCE });
  await second.getByText('No rooms have been indexed on this device yet.').waitFor(PATIENCE);
  await second.getByText('Index a Room', { exact: true }).click(PATIENCE);
  const again = second.getByTestId('index-room-picker');
  await again.locator(`[data-room-id="${vault}"]`).click(PATIENCE);
  await again.waitFor({ state: 'detached', ...PATIENCE });
  await second.keyboard.press('Escape');
  await second.locator('input[name="searchInput"]').waitFor(PATIENCE);
  await eventuallyFinds(second, 2);
  indexState = 'remade';

  // The worker broken on purpose is the one error there may be.
  assert.deepEqual(
    errors.filter((error) => !error.includes('broken on purpose by a test')),
    []
  );
};

try {
  try {
    await run();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    const texts = await Promise.all(
      pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => ''))
    );
    pages.forEach((page, index) => {
      console.error(['URL', page.url()].join(': '));
      console.error(['PAGE', texts[index].slice(0, 1500)].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-25);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify(
      indexState !== 'unavailable'
        ? {
            browser: browserName,
            index: indexState,
            live: true,
            history: true,
            open: true,
            deletedLeaves: true,
            countLoaded: true,
            notFinalWhileFetching: true,
            notStartedIsKept: indexState !== 'available',
            unreadableIsReset: indexState === 'remade',
          }
        : { browser: browserName, index: indexState }
    )
  );
} finally {
  await browser.close();
  gate?.close();
}
