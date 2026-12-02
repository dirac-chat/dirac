// Drives the search of encrypted rooms in the real app against a real
// homeserver. The homeserver cannot read those rooms, so each device keeps an
// index of its own: what arrives is indexed as it comes, and the history of
// a room once the room is picked for it. Two browsers are two devices of one
// account. It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, keepLinkPreviewsOff, say } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
const pages = [];

/** A browser of its own: to the homeserver, another device of the account. */
const newDevice = async () => {
  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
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
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

let indexState = 'available';

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const vault = await outside.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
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
  /** Opens the search of encrypted rooms and asks for a term. */
  const openSearch = async (page, term) => {
    await page.getByTestId('search-tab').click();
    await page.getByRole('tab', { name: 'Encrypted Channels', exact: true }).click();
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

  // The first device gives the account its recovery, and writes in an
  // encrypted room.
  const first = await newDevice();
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
  await first.getByTestId('search-tab').click();
  await first.getByRole('tab', { name: 'Encrypted Channels', exact: true }).click();
  const available = await Promise.race([
    first
      .locator('input[name="searchInput"]')
      .waitFor(PATIENCE)
      .then(() => true),
    first
      .getByText('Persistent local storage is unavailable')
      .waitFor(PATIENCE)
      .then(() => false),
  ]);
  if (!available) {
    indexState = 'unavailable';
    assert.deepEqual(errors, []);
    return;
  }

  // What it wrote was indexed as it came back with the sync: the search of
  // encrypted rooms finds it, with the match marked.
  await openSearch(first, 'lantern');
  await eventuallyFinds(first, 2);
  await results(first).first().getByText('lantern', { exact: true }).waitFor();
  assert.match(await results(first).nth(0).innerText(), /lantern/);

  // A second device opens the account's recovery. Its index starts empty:
  // the messages were sent before it existed. Its first sync brings them
  // too, and once it is verified their keys come from the backup, but they
  // are the room's history all the same.
  const second = await newDevice();
  await second.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  await second.getByTestId('recovery-tab').click();
  const verify = second.getByTestId('recovery-dialog');
  await verify.locator('input[name="keyInput"]').fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.waitFor({ state: 'detached', ...PATIENCE });
  await second.locator(`[data-room-id="${vault}"]`).waitFor(PATIENCE);
  await openSearch(second, 'lantern');
  await second
    .getByText('only includes messages this device has already indexed')
    .waitFor(PATIENCE);
  // Asked again a while later, so that what was indexed meanwhile shows.
  await second.waitForTimeout(2000);
  await second.locator('input[name="searchInput"]').press('Enter');
  await second.waitForTimeout(1000);
  assert.equal(await results(second).count(), 0);

  // The room is picked for indexing in the settings, and its history is
  // fetched, decrypted with the keys from the backup, and indexed.
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Search', exact: true }).click();
  await second.getByText('Index a Room', { exact: true }).click(PATIENCE);
  const picker = second.getByTestId('index-room-picker');
  await picker.locator(`[data-room-id="${vault}"]`).click(PATIENCE);
  await picker.waitFor({ state: 'detached', ...PATIENCE });
  await second.getByText('Vault', { exact: true }).first().waitFor(PATIENCE);
  await second.keyboard.press('Escape');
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
      indexState === 'available'
        ? {
            browser: browserName,
            index: indexState,
            live: true,
            history: true,
            open: true,
            deletedLeaves: true,
          }
        : { browser: browserName, index: indexState }
    )
  );
} finally {
  await browser.close();
}
