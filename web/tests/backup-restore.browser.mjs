// Drives the automatic restore of the key backup in the real app against a
// real homeserver, with two browsers as two devices of one account. The
// first device sets recovery up, writes in an encrypted room and closes, so
// that the room's key is in the backup alone. The second opens recovery and
// is refused every room key of a single room or message from the backup: it
// reads the old messages and finds them with the search only because it
// restored the whole backup by itself, without the room being opened. Restore
// Backup on the Devices page still fetches it again. It needs what the `app`
// suite needs, and an account that has never used encryption; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff, say } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };
const MESSAGES = ['The keeper logs a storm at dusk', 'The keeper logs calm seas at dawn'];

const errors = [];
const consoleLines = [];
const pages = [];

/**
 * A browser of its own: to the homeserver, another device of the account.
 * `prepare` sets the context up before the app loads.
 */
const newDevice = async (prepare = async () => {}) => {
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
  await prepare(context);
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
let routeState = 'available';

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const vault = await outside.createRoom({
    name: 'Logbook',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const roomRow = (page) =>
    page.locator(`[data-room-id="${vault}"]:not([data-testid])`).getByText('Logbook', {
      exact: true,
    });

  // The first device gives the account its recovery, writes in the
  // encrypted room, waits until the backup holds the room's key, and closes.
  const first = await newDevice();
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await first.getByTestId('recovery-tab').click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByText('Show', { exact: true }).click(PATIENCE);
  const recoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await roomRow(first).click();
  await first.getByTestId('room-title').getByText('Logbook', { exact: true }).waitFor(PATIENCE);
  // eslint-disable-next-line no-restricted-syntax
  for (const text of MESSAGES) {
    // eslint-disable-next-line no-await-in-loop
    await say(first, text);
    // eslint-disable-next-line no-await-in-loop
    await first.getByTestId('timeline').getByText(text, { exact: true }).waitFor(PATIENCE);
  }
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);
  await first.context().close();

  // The second device runs its backend in a dedicated worker, whose requests
  // the browser lets the suite see (a shared worker's it does not). Every
  // room key of a single room or message is refused it, as if the backup
  // held none; the whole backup it may fetch.
  const whole = [];
  let seen = 0;
  const second = await newDevice(async (context) => {
    await context.addInitScript(() => {
      delete window.SharedWorker;
    });
    // Whether the browser lets the suite see the worker's requests at all.
    await context.route(
      (url) => url.pathname.includes('/_matrix/client/'),
      async (route) => {
        seen += 1;
        await route.fallback();
      }
    );
    await context.route(
      (url) =>
        url.pathname.includes('/_matrix/client/') && url.pathname.includes('/room_keys/keys'),
      async (route) => {
        if (route.request().method() !== 'GET') {
          await route.fallback();
          return;
        }
        const url = new URL(route.request().url());
        if (url.pathname.split('/room_keys/keys')[1]) {
          await route.fulfill({
            status: 404,
            json: { errcode: 'M_NOT_FOUND', error: 'refused by the suite' },
          });
          return;
        }
        const asked = { version: url.searchParams.get('version'), answered: false };
        whole.push(asked);
        const response = await route.fetch();
        await route.fulfill({ response });
        asked.answered = true;
      }
    );
  });

  // It opens recovery, and restores the whole backup by itself, before the
  // room is ever opened.
  await second.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  if (seen === 0) {
    // WebKit under Playwright does not show a worker's requests to the
    // suite: nothing can be refused or counted there.
    routeState = 'unavailable';
    assert.deepEqual(errors, []);
    return;
  }
  await second.getByTestId('recovery-tab').click();
  const verify = second.getByTestId('recovery-dialog');
  await verify.locator('input[name="keyInput"]').fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => whole.some((asked) => asked.answered), PATIENCE);
  const version = (await outside.get('/room_keys/version')).version;
  assert.deepEqual(
    whole.map((asked) => asked.version),
    [version],
    'the backup is restored once, by itself'
  );

  // The search finds the old messages once the room is picked for the index:
  // its history is read with the keys the restore brought.
  await second.getByTestId('search-tab').click();
  await second.getByRole('tab', { name: 'Encrypted Channels', exact: true }).click();
  const available = await Promise.race([
    second
      .locator('input[name="searchInput"]')
      .waitFor(PATIENCE)
      .then(() => true),
    second
      .getByText(
        /Encrypted search is unavailable in this window because Dirac cannot access the private storage/
      )
      .waitFor(PATIENCE)
      .then(() => false),
  ]);
  if (available) {
    await second.getByTestId('account-tab').click();
    await second.getByRole('button', { name: 'Search', exact: true }).click();
    await second.getByText('Index a Room', { exact: true }).click(PATIENCE);
    const picker = second.getByTestId('index-room-picker');
    await picker.locator(`[data-room-id="${vault}"]`).click(PATIENCE);
    await picker.waitFor({ state: 'detached', ...PATIENCE });
    await second.keyboard.press('Escape');
    await second.getByTestId('search-tab').click();
    await second.getByRole('tab', { name: 'Encrypted Channels', exact: true }).click();
    const input = second.locator('input[name="searchInput"]');
    await input.fill('keeper');
    const results = second
      .locator(`[data-testid="search-result-group"][data-room-id="${vault}"]`)
      .getByTestId('search-result');
    await eventually(async () => {
      await input.press('Enter');
      await second.waitForTimeout(500);
      return (await results.count()) === MESSAGES.length;
    }, PATIENCE);
  } else {
    indexState = 'unavailable';
  }

  // The room opens with the old messages readable.
  await roomRow(second).click();
  // eslint-disable-next-line no-restricted-syntax
  for (const text of MESSAGES) {
    // eslint-disable-next-line no-await-in-loop
    await second.getByTestId('timeline').getByText(text, { exact: true }).waitFor(PATIENCE);
  }

  // Restore Backup on the Devices page fetches the backup again, and says
  // that this device held every key already.
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Devices', exact: true }).click();
  const backup = second.locator('[data-testid="key-backup"][data-state="enabled"]');
  await backup.waitFor(PATIENCE);
  await backup.getByLabel('Backup Options').click();
  await second
    .locator('button[aria-disabled="false"]', { hasText: 'Restore Backup' })
    .click(PATIENCE);
  await second
    .getByTestId('backup-restored')
    .getByText(
      /^Restored [1-9]\d* keys? of the \d+ in the backup: 0 new, \d+ already on this device\.$/
    )
    .waitFor(PATIENCE);
  assert.equal(whole.length, 2, 'Restore Backup fetches the backup again');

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
      routeState === 'available'
        ? {
            browser: browserName,
            restoredByItself: true,
            readable: true,
            index: indexState,
            found: indexState === 'available',
            restoreAgain: true,
          }
        : { browser: browserName, workerRequests: routeState }
    )
  );
} finally {
  await browser.close();
}
