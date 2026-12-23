// Drives the encryption tools of the Devices settings in the real app against
// a real homeserver: one device writes in an encrypted room, exports its room
// keys to a file and sets recovery up. A reset it stops at the password, or
// gives a wrong password, changes nothing. A second device of the same
// account imports the file and reads the message. A reset it stops changes
// nothing either, though it holds none of the identity's keys. Unable to
// open recovery, it resets the account's identity from two windows at once:
// one gets the new recovery key, even when closed while it works, and the
// other is told. "Not Now" leaves the key waiting, and the Devices page shows
// it again. The first device is told that it has to be verified again, and
// joins the new identity with that key.
// It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { continueForNow, device, keepLinkPreviewsOff, say } from './support/homeserver.mjs';
import { closeSettings, exportKeys, openSettings, settingRow } from './support/openSettings.mjs';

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
const SECRET = 'the spare key is under the blue pot';
const FILE_PASSWORD = 'lighthouse at low tide';
const HEADER = '-----BEGIN MEGOLM SESSION DATA-----';

const errors = [];
const consoleLines = [];
const pages = [];

/** A browser of its own: to the homeserver, another device of the account. */
const newDevice = async () => {
  const context = await browser.newContext({ acceptDownloads: true });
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

const openVault = async (page, vault) => {
  await page
    .locator(`[data-room-id="${vault}"]`)
    .getByText('Vault', { exact: true })
    .click(PATIENCE);
  await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
};

const openDevices = async (page) => {
  await openSettings(page, 'Devices & Encryption');
  await settingRow(page, 'verified').waitFor(PATIENCE);
};

/**
 * Opens the reset dialog on the Devices page and goes past the warning and
 * the new passphrase.
 */
const startReset = async (page) => {
  await settingRow(page, 'recovery').getByRole('button', { name: 'Recovery key: Change' }).click();
  await page.getByRole('menuitemradio', { name: /^Reset your identity/ }).click();
  const dialog = page.getByTestId('reset-dialog');
  const phase = (name) => page.locator(`[data-testid="reset-dialog"][data-phase="${name}"]`);
  await phase('warning').waitFor(PATIENCE);
  await dialog.getByRole('button', { name: 'Reset', exact: true }).click();
  await phase('setup').waitFor(PATIENCE);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  return { dialog, phase };
};

/** The account's master key, as the homeserver has it. */
const masterKey = async (outside) => {
  const keys = await outside.post('/keys/query', { device_keys: { [outside.userId]: [] } });
  return JSON.stringify(keys.master_keys?.[outside.userId]?.keys ?? null);
};

let asked = false;
let closedWhileRunning = false;

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const vault = await outside.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });

  // The first device writes in the encrypted room. The account has no
  // recovery, so nothing but this device holds the message's key.
  const first = await newDevice();
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await openVault(first, vault);
  await say(first, SECRET);
  await first.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);

  // It exports its room keys to a file protected by a password.
  await openDevices(first);
  const backup = await exportKeys(first, FILE_PASSWORD, PATIENCE);

  // An export that never answers is given up, and the page says so: once
  // its key derivation never ends, once its answer never reaches the tab
  // (faults the account's worker puts in its way, in a development build,
  // with the page's bound on silence shortened). No file is saved, and the
  // export that follows goes through.
  const exportButton = backup.getByRole('button', { name: 'Export', exact: true });
  let saved = 0;
  const onDownload = () => {
    saved += 1;
  };
  first.on('download', onDownload);
  await first.evaluate(() => {
    globalThis.diracTestSilenceMs = 3_000;
  });
  const arm = (t) =>
    first.evaluate(
      (fault) =>
        new Promise((resolve) => {
          const channel = new BroadcastChannel('dirac-test-faults');
          channel.onmessage = (event) => {
            if (event.data?.t !== 'armed' || event.data.what !== fault) return;
            channel.close();
            resolve();
          };
          channel.postMessage({ t: fault });
        }),
      t
    );
  const said = backup.getByText('This took too long and was stopped. Try again.');
  const givenUp = async (fault) => {
    await arm(fault);
    await exportButton.click();
    // A try under way shows no message of the one before.
    await said.waitFor({ state: 'detached', ...PATIENCE });
    await said.waitFor(PATIENCE);
    assert.ok(await exportButton.isEnabled(), `${fault}: the export cannot be tried again`);
    await arm('disarm');
  };
  await givenUp('stall-derive');
  await givenUp('drop-export-answer');
  await first.evaluate(() => {
    delete globalThis.diracTestSilenceMs;
  });
  first.off('download', onDownload);
  assert.equal(saved, 0, 'an export that was given up saved a file');

  const [download] = await Promise.all([
    first.waitForEvent('download', PATIENCE),
    backup.getByRole('button', { name: 'Export', exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'dirac-keys.txt');
  const keyFile = join(tmpdir(), `dirac-keys-${Date.now()}.txt`);
  await download.saveAs(keyFile);
  const exported = await readFile(keyFile, 'utf8');
  assert.ok(exported.startsWith(HEADER), exported.slice(0, 80));

  // Back to the room list, without the settings.
  await backup.getByRole('button', { name: 'Close' }).click();
  await closeSettings(first, PATIENCE);
  await first.reload();

  // The first device sets recovery up: a key backup, and the secret storage
  // that holds the identity's keys.
  const firstTab = first.getByTestId('recovery-tab');
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await firstTab.click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByTestId('recovery-key').waitFor(PATIENCE);
  await setup.getByText('Show', { exact: true }).click();
  const oldRecoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
  // The dialog goes on once the key is saved or copied.
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await firstTab.waitFor({ state: 'detached', ...PATIENCE });
  const recovery = async () => ({
    master: await masterKey(outside),
    backup: (await outside.get('/room_keys/version')).version,
    defaultKey: (await outside.getAccountData('m.secret_storage.default_key')).key,
  });
  const before = await recovery();

  // A reset stopped at the password step, and one given a wrong password,
  // leave the account and this device as they were.
  await openDevices(first);
  const stopReset = async (page, password) => {
    const { dialog, phase } = await startReset(page);
    await phase('password').waitFor(PATIENCE);
    if (password) {
      await dialog.locator('input[name="passwordInput"]').fill(password);
      await dialog.getByRole('button', { name: 'Reset', exact: true }).click();
      await dialog.getByText('That is not your password.').waitFor(PATIENCE);
    }
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
  };
  await stopReset(first, undefined);
  await stopReset(first, 'not the password');
  assert.deepEqual(await recovery(), before, 'the account is as it was');
  await closeSettings(first, PATIENCE);
  await first.reload();

  // A second device, with no way to open recovery, cannot read the message.
  const second = await newDevice();
  await continueForNow(second, PATIENCE);
  await second.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  await openVault(second, vault);
  const timeline = second.getByTestId('timeline');
  await timeline
    .getByText(/predates this login|room key for this message|Verify this device/)
    .waitFor(PATIENCE);
  assert.equal(await timeline.getByText(SECRET).count(), 0);

  // It imports the file: a wrong password is refused, the right one brings
  // the key in.
  await openDevices(second);
  await settingRow(second, 'keyFile').getByRole('button', { name: 'Import message keys' }).click();
  const imports = second.getByTestId('import-keys');
  const [chooser] = await Promise.all([
    second.waitForEvent('filechooser', PATIENCE),
    imports.getByRole('button', { name: 'Choose a file' }).click(),
  ]);
  await chooser.setFiles(keyFile);
  const filePassword = imports.getByLabel('Password of the file', { exact: true });
  await filePassword.fill('not the password');
  await imports.getByRole('button', { name: 'Import', exact: true }).click();
  await imports.getByText('That is not the password of this file').waitFor(PATIENCE);
  await filePassword.fill(FILE_PASSWORD);
  await imports.getByRole('button', { name: 'Import', exact: true }).click();
  const imported = imports.getByRole('status');
  await imported.waitFor(PATIENCE);
  assert.match(
    await imported.innerText(),
    /^Imported [1-9]\d* new keys? of [1-9]\d* in the file\.$/
  );

  // The message is readable, also after a reload.
  await imports.getByRole('button', { name: 'Close' }).click();
  await closeSettings(second, PATIENCE);
  await second.reload();
  await openVault(second, vault);
  await second.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);

  // The first device has heard of the second and asked for the account's
  // keys again. It still holds the identity's keys: verified, with recovery
  // open, also after a reload.
  await first.reload();
  await openDevices(first);
  const isVerified = async () => {
    await settingRow(first, 'verified').getByText('This device is verified').waitFor(PATIENCE);
    await settingRow(first, 'recovery').getByText('Recovery key is set up').waitFor(PATIENCE);
  };
  await isVerified();
  await closeSettings(first, PATIENCE);
  await first.reload();

  // The second device holds none of the identity's keys. A reset it stops
  // at the password, or gives a wrong one, leaves it the account's identity:
  // the first device is still verified. The second, which does not hold the
  // identity as verified, vouches for no device: it shows the first one
  // neither verified nor unverified.
  await openDevices(second);
  await stopReset(second, undefined);
  await stopReset(second, 'not the password');
  assert.deepEqual(await recovery(), before, 'the account is as it was');
  await openDevices(first);
  await isVerified();
  await closeSettings(first, PATIENCE);
  await first.reload();
  const seenBySecond = settingRow(second, 'deviceList')
    .locator('[data-row]')
    .filter({ hasNotText: 'This device' });
  await seenBySecond.first().waitFor(PATIENCE);
  assert.equal(await seenBySecond.getByText(/\b(Not )?verified/i).count(), 0);

  // The second device resets the account's identity. A homeserver that asks
  // who is there gets the password: a wrong one is refused, the right one
  // goes through. The new recovery key is shown once.
  const { dialog: reset, phase } = await startReset(second);
  await Promise.race([phase('password').waitFor(PATIENCE), phase('key').waitFor(PATIENCE)]);
  asked = (await phase('password').count()) > 0;
  if (asked) {
    // A second window of the same browser, and so of the same backend,
    // starts a reset too. It waits while this window is at the password:
    // one reset at a time.
    const twin = await second.context().newPage();
    await keepLinkPreviewsOff(twin);
    twin.on('pageerror', (error) => errors.push(error.message));
    pages.push(twin);
    // Without the settings that are open there.
    await twin.goto(second.url().split('?')[0]);
    await openDevices(twin);
    const { dialog: twinReset, phase: twinPhase } = await startReset(twin);
    await twin.waitForTimeout(2_000);
    assert.equal(await twinPhase('password').count(), 0, 'the second reset waits');

    const passwordInput = reset.locator('input[name="passwordInput"]');
    await passwordInput.fill('not the password');
    await reset.getByRole('button', { name: 'Reset', exact: true }).click();
    await reset.getByText('That is not your password.').waitFor(PATIENCE);
    await passwordInput.fill(accounts[0].password);

    // The first window goes on, and is closed while the reset runs; it
    // comes back with the key once it is done. The other is told.
    await reset.getByRole('button', { name: 'Reset', exact: true }).click();
    closedWhileRunning = await reset
      .getByRole('button', { name: 'Close' })
      .click({ timeout: 2_000 })
      .then(
        () => true,
        () => false
      );
    await twinReset.getByText('reset a moment ago, in another window').waitFor(PATIENCE);
    await twinReset.getByRole('button', { name: 'Close' }).click();
    await twinReset.waitFor({ state: 'detached', ...PATIENCE });
    await twin.close();
  }
  await phase('key').waitFor(PATIENCE);
  const shown = reset.getByTestId('recovery-key');
  await reset.getByText('Show', { exact: true }).click();
  const recoveryKey = (await shown.innerText()).trim();
  assert.match(recoveryKey, /^[A-Za-z0-9]{4}( [A-Za-z0-9]{4})+$/);
  // "Not Now" leaves the new key waiting: the Devices page offers to finish,
  // and shows the same key again.
  await reset.getByRole('button', { name: 'Not Now', exact: true }).click();
  await reset.waitFor({ state: 'detached', ...PATIENCE });
  const progress = second.locator('[data-testid="reset-progress"][data-progress="finishRecovery"]');
  await progress.getByRole('button', { name: 'Finish Setting Up Recovery' }).click(PATIENCE);
  const finish = second.getByTestId('finish-reset');
  await finish.getByText('Show', { exact: true }).click(PATIENCE);
  assert.equal((await finish.getByTestId('recovery-key').innerText()).trim(), recoveryKey);
  // The dialog goes on once the key is saved or copied.
  await finish.getByRole('button', { name: 'Download', exact: true }).click();
  await finish.getByRole('button', { name: 'I Have Saved It' }).click();
  await finish.waitFor({ state: 'detached', ...PATIENCE });
  await second.getByTestId('reset-progress').waitFor({ state: 'detached', ...PATIENCE });
  const after = await recovery();
  assert.notEqual(after.master, before.master, 'the identity is a new one');
  assert.notEqual(after.backup, before.backup, 'the old key backup is gone');
  assert.notEqual(after.defaultKey, before.defaultKey, 'recovery has a new key');

  // The device that reset is verified by the new identity, and the
  // account has recovery again.
  await settingRow(second, 'verified').getByText('This device is verified').waitFor(PATIENCE);
  await second.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });

  // The first device is no longer verified, and joins the new identity with
  // the new recovery key.
  // The old recovery key is refused.
  const verifyTab = first.locator('[data-testid="recovery-tab"][data-need="verify"]');
  await verifyTab.waitFor(PATIENCE);
  await verifyTab.click();
  const verify = first.getByTestId('recovery-dialog');
  await verify
    .getByText('Your identity was reset on another device. Verify this device again.')
    .waitFor(PATIENCE);
  const keyInput = verify.locator('input[name="keyInput"]');
  await keyInput.fill(oldRecoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.getByText('That is not the recovery key or passphrase').waitFor(PATIENCE);
  await keyInput.fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await verify.getByRole('button', { name: 'Done', exact: true }).click();
  await verify.waitFor({ state: 'detached', ...PATIENCE });
  await first.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });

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
    const dialogs = await Promise.all(
      pages.map((page) =>
        page
          .locator('[role="dialog"], [data-testid$="-dialog"]')
          .allInnerTexts()
          .catch(() => [])
      )
    );
    pages.forEach((page, index) => {
      console.error(['URL', page.url()].join(': '));
      console.error(['PAGE', texts[index].slice(0, 1200)].join(': '));
      console.error(['DIALOGS', JSON.stringify(dialogs[index])].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      export: true,
      import: true,
      reset: true,
      password: asked,
      closedWhileRunning,
    })
  );
} finally {
  await browser.close();
}
