// Drives the verification of one device by another in the real app against
// a real homeserver, with a browser per device of one account: a new device
// asks, a verified one accepts, both show the same emoji and both say so.
// The new device then reads the encrypted history. A third device is turned
// down. It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, say } from './support/homeserver.mjs';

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
const SECRET = 'the tide table is in the blue folder';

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
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

const dialogOf = (page) => page.getByTestId('verification-dialog');
const inPhase = (page, phase) =>
  page.locator(`[data-testid="verification-dialog"][data-phase="${phase}"]`);

/**
 * Asks from a new device until a verified one shows the request. A device
 * that has only just logged in can ask before the others have heard of it,
 * and such a request is dropped: the user asks again, and so does this.
 */
const ask = async (from, to) => {
  await from.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  await from.getByTestId('recovery-tab').click();
  await from
    .getByTestId('recovery-dialog')
    .getByRole('button', { name: 'Use Another Device' })
    .click();
  await inPhase(from, 'requested').getByText('Waiting for your other device').waitFor(PATIENCE);
  let asked = 1;
  await eventually(async () => {
    const arrived = await inPhase(to, 'requested')
      .waitFor({ timeout: 8_000 })
      .then(
        () => true,
        () => false
      );
    if (arrived) return true;
    asked += 1;
    await dialogOf(from).getByRole('button', { name: 'Ask Again' }).click();
    return false;
  }, PATIENCE);
  return asked;
};

let asked = 0;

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
    await page.locator(`[data-room-id="${vault}"]`).getByText('Vault', { exact: true }).click();
    await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  };

  // The first device gives the account its identity and its recovery, and
  // writes in an encrypted room.
  const first = await newDevice();
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await first.getByTestId('recovery-tab').click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await openVault(first);
  await say(first, SECRET);
  await first.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);

  // A second device cannot read the message. Instead of the recovery key it
  // asks the first device.
  const second = await newDevice();
  await openVault(second);
  const timeline = second.getByTestId('timeline');
  await timeline.getByText('Verify this device', { exact: false }).waitFor(PATIENCE);
  assert.equal(await timeline.getByText(SECRET).count(), 0);
  asked = await ask(second, first);

  // The first device says who asks, and accepts. Both show the same seven
  // emoji.
  await dialogOf(first).getByText('asks to be verified').waitFor(PATIENCE);
  await dialogOf(first).getByRole('button', { name: 'Accept' }).click();
  await inPhase(first, 'compare').waitFor(PATIENCE);
  await inPhase(second, 'compare').waitFor(PATIENCE);
  const shown = (page) => page.getByTestId('verification-emojis').innerText();
  const emojis = await shown(first);
  assert.equal(await shown(second), emojis);
  assert.equal(await first.getByTestId('verification-emojis').locator('> *').count(), 7);

  // One says that they match and waits for the other; then both are done.
  await dialogOf(second).getByRole('button', { name: 'They Match' }).click();
  await inPhase(second, 'confirmed').getByText('Waiting for your other device').waitFor(PATIENCE);
  await dialogOf(first).getByRole('button', { name: 'They Match' }).click();
  await inPhase(first, 'done').getByText('is verified').waitFor(PATIENCE);
  await inPhase(second, 'done').getByText('This device is verified').waitFor(PATIENCE);
  await dialogOf(first).getByRole('button', { name: 'Done' }).click();
  await dialogOf(second).getByRole('button', { name: 'Done' }).click();
  await dialogOf(first).waitFor({ state: 'detached', ...PATIENCE });
  await dialogOf(second).waitFor({ state: 'detached', ...PATIENCE });

  // The second device was handed the account's secrets: nothing is left to
  // do, and the message is readable where it stands.
  await second.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
  await timeline.getByText(SECRET).waitFor(PATIENCE);

  // Its settings agree: this device and the first are vouched for.
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Devices', exact: true }).click();
  await second
    .getByTestId('current-device')
    .getByText('Verified', { exact: true })
    .waitFor(PATIENCE);
  await second
    .getByTestId('other-devices')
    .locator(`[data-device-id]:not([data-device-id="${outside.deviceId}"])`)
    .getByText('Verified', { exact: true })
    .waitFor(PATIENCE);
  await second.keyboard.press('Escape');

  // A third device asks too, and is turned down: it says so, and stays
  // unverified.
  const third = await newDevice();
  await ask(third, second);
  await dialogOf(second).getByRole('button', { name: 'Decline' }).click();
  await dialogOf(second).waitFor({ state: 'detached', ...PATIENCE });
  await inPhase(third, 'cancelled').getByText('was cancelled').waitFor(PATIENCE);
  await dialogOf(third).getByText('Close', { exact: true }).click();
  await dialogOf(third).waitFor({ state: 'detached', ...PATIENCE });
  await third.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);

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
      console.error(['PAGE', texts[index].slice(0, 1200)].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({ browser: browserName, verify: true, history: true, decline: true, asked })
  );
} finally {
  await browser.close();
}
