// Drives recovery of the encrypted history in the real app against a real
// homeserver: one device sets recovery up and writes in an encrypted room, a
// second device of the same account reads the message once it has been given
// the recovery key. The second device then looks at the account's devices,
// renames itself and signs the others out: here, or at the identity
// provider the homeserver names, if it names one. It needs what the `app`
// suite needs; see the README.

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as signWith } from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright-core';
import {
  continueForNow,
  device,
  eventually,
  keepLinkPreviewsOff,
  say,
  signInPrompt,
  signInsToAsk,
} from './support/homeserver.mjs';
import {
  backupDetails,
  deviceRow,
  openPage,
  openSettings,
  settingRow,
  settingsOf,
} from './support/openSettings.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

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
const SECRET = 'the combination is 12-34';

const errors = [];
const consoleLines = [];
const pages = [];

// A recovery key is never printed, not even by a failed assertion or in what
// the pages showed when a step failed: keys are compared by their digests,
// and taken out of anything the suite prints.
const KEY_SHAPE = /^[A-Za-z0-9]{4}( [A-Za-z0-9]{4})+$/;
const digest = (key) => createHash('sha256').update(key).digest('hex');
const assertKeyShape = (key, what) =>
  assert.ok(KEY_SHAPE.test(key), `${what} is groups of four letters and digits`);
const redact = (text) =>
  text.replace(/[A-Za-z0-9]{4}( [A-Za-z0-9]{4}){3,}/g, '[a recovery key, left out]');

/** A browser of its own: to the homeserver, another device of the account. */
/**
 * @param {{ user: string, password: string }} [account]
 * @param {(context: import('playwright-core').BrowserContext) => Promise<void>} [prepare]
 */
const newDevice = async (account = accounts[0], prepare = undefined) => {
  // WebKit lets no request be seen once a service worker has the page.
  const context = await browser.newContext(
    prepare && browserName === 'webkit' ? { serviceWorkers: 'block' } : {}
  );
  if (prepare) await prepare(context);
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
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return page;
};

const openVault = async (page, vault) => {
  await page.locator(`[data-room-id="${vault}"]`).getByText('Vault', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
};

let asked = false;

/**
 * The account management page of the identity provider the homeserver
 * names, when it names one whose page is the issuer's, over https.
 */
const accountManagement = async () => {
  const response = await fetch(`${homeserver}/_matrix/client/v1/auth_metadata`).catch(
    () => undefined
  );
  if (!response?.ok) return undefined;
  const metadata = await response.json();
  const page = metadata.account_management_uri ?? metadata.issuer;
  if (typeof page !== 'string' || typeof metadata.issuer !== 'string') return undefined;
  const at = new URL(page);
  return at.protocol === 'https:' && at.origin === new URL(metadata.issuer).origin
    ? page
    : undefined;
};
const provider = await accountManagement();

/** Signs devices of the account out over the homeserver's API, with the password. */
const signOutOutside = async (deviceIds) => {
  const { access_token: token, device_id: own } = await (
    await fetch(`${homeserver}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: accounts[0].user },
        password: accounts[0].password,
      }),
    })
  ).json();
  const remove = (auth) =>
    fetch(`${homeserver}/_matrix/client/v3/delete_devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      // With the device this login made, which would be listed otherwise.
      body: JSON.stringify({ devices: [...deviceIds, own], auth }),
    });
  let response = await remove(undefined);
  if (response.status === 401) {
    const { session } = await response.json();
    response = await remove({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: accounts[0].user },
      password: accounts[0].password,
      session,
    });
  }
  assert.ok(response.ok, `the devices are signed out: ${await response.text()}`);
};

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const vault = await outside.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });

  // The first login of an account gives it its identity. The account has no
  // recovery yet, and the sidebar offers to set it up.
  const first = await newDevice();
  const firstTab = first.getByTestId('recovery-tab');
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  // Verified from its sign-in on, it is not asked to verify.
  assert.deepEqual(await signInsToAsk(first), {});
  assert.equal(await signInPrompt(first).count(), 0);
  await firstTab.click();
  const dialog = first.getByTestId('recovery-dialog');
  await dialog.getByRole('button', { name: 'Continue' }).click();

  // The key is shown once, hidden until asked for, and the offer goes away.
  const shown = dialog.getByTestId('recovery-key');
  await shown.waitFor(PATIENCE);
  assert.match(await shown.innerText(), /^[*\s]+$/);
  // The dialog goes on once the key is saved, copied or shown, and not
  // before.
  const done = dialog.getByRole('button', { name: 'I Have Saved It' });
  assert.equal(await done.isDisabled(), true, 'the dialog can go on with no copy of the key');
  await dialog.getByTestId('recovery-key-hint').waitFor(PATIENCE);
  // A copy the clipboard refuses says so and keeps the dialog.
  await first.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('refused'));
    document.execCommand = () => false;
  });
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
  assert.match(
    await dialog.getByTestId('recovery-key-notice').innerText(PATIENCE),
    /could not be copied.*show it and write it down/
  );
  assert.equal(await done.isDisabled(), true, 'the dialog can go on after a failed copy');
  // Shown, as the notice says, the key can be written down: the dialog goes
  // on.
  await dialog.getByText('Show', { exact: true }).click();
  const recoveryKey = (await shown.innerText()).trim();
  assertKeyShape(recoveryKey, 'the recovery key');
  await eventually(async () => !(await done.isDisabled()), PATIENCE);
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  await done.click();
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await firstTab.waitFor({ state: 'detached', ...PATIENCE });

  // It writes in an encrypted room, and the key of the message goes to the
  // backup on the homeserver.
  await openVault(first, vault);
  await say(first, SECRET);
  await first.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);

  // A second device is asked at its sign-in to verify itself, with the
  // dialog the sidebar opens, and asked again after a reload before it
  // answered.
  const second = await newDevice();
  const prompt = signInPrompt(second);
  await prompt.getByText('Verify This Device', { exact: true }).waitFor(PATIENCE);
  await prompt.locator('input[name="keyInput"]').waitFor(PATIENCE);
  await prompt.getByRole('button', { name: 'Use Another Device' }).waitFor(PATIENCE);
  await second.reload();
  await prompt.getByText('Verify This Device', { exact: true }).waitFor(PATIENCE);
  // It goes on unverified: the sidebar keeps saying so, and the sign-in is
  // not asked again, also after a reload.
  await continueForNow(second, PATIENCE);
  const secondTab = second.getByTestId('recovery-tab');
  await second.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  assert.deepEqual(await signInsToAsk(second), {});
  await second.reload();
  await second.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  assert.equal(await prompt.count(), 0);

  // It is told that it is not verified, and cannot read the message.
  await openVault(second, vault);
  const timeline = second.getByTestId('timeline');
  await timeline.getByText('Verify this device', { exact: false }).waitFor(PATIENCE);
  assert.equal(await timeline.getByText(SECRET).count(), 0);

  // A wrong key is refused, and says so. The right one verifies the device,
  // and the message becomes readable where it stands.
  await secondTab.click();
  const verify = second.getByTestId('recovery-dialog');
  const keyInput = verify.locator('input[name="keyInput"]');
  await keyInput.fill('EsTc 1234 5678 9abc');
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.getByText('That is not the recovery key or passphrase').waitFor(PATIENCE);
  await keyInput.fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await verify.getByRole('button', { name: 'Done', exact: true }).click();
  await verify.waitFor({ state: 'detached', ...PATIENCE });
  await secondTab.waitFor({ state: 'detached', ...PATIENCE });
  await timeline.getByText(SECRET).waitFor(PATIENCE);

  // It stays verified after a reload.
  await second.reload();
  await second.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
  assert.equal(await second.getByTestId('recovery-tab').count(), 0);

  // The settings list the account's devices: this one, and the others. The
  // account vouches for the two that hold its identity; the one that only
  // ever talked to the homeserver takes no part in encryption.
  await openSettings(second, 'Devices & Encryption');
  await settingRow(second, 'verified').getByText('This device is verified').waitFor(PATIENCE);
  const listOf = settingRow(second, 'deviceList').locator('[data-row]');
  const current = listOf.filter({ hasText: 'This device' });
  const others = listOf.filter({ hasNotText: 'This device' });
  await current.getByText(/^Verified/).waitFor(PATIENCE);
  const stranger = deviceRow(second, outside.deviceId);
  await stranger.getByText(/^No encryption/).waitFor(PATIENCE);
  const sibling = others.filter({ hasNotText: 'No encryption' });
  await sibling.getByText(/^Verified/).waitFor(PATIENCE);
  assert.equal(await others.count(), 2);

  // A new name reaches the homeserver.
  await current.getByRole('button', { name: /^Name and details of / }).click();
  await current.getByRole('textbox', { name: /^Name of / }).fill('Harbor laptop');
  await current.getByRole('button', { name: 'Save', exact: true }).click();
  // Its row says beside the name which device this is.
  await current.getByText(/^Harbor laptop\b/).waitFor(PATIENCE);
  const listed = await outside.get('/devices');
  assert.ok(listed.devices.some((entry) => entry.display_name === 'Harbor laptop'));

  // The encryption backup: this device backs keys up, says what the
  // homeserver holds, and fetches every key from it again.
  const backup = settingRow(second, 'backup');
  await backup.getByText('Message key backup is on').waitFor(PATIENCE);
  await backup.getByText(/^[1-9]\d* message keys? backed up\.$/).waitFor(PATIENCE);
  const details = await backupDetails(second, PATIENCE);
  // Offered once the restore this device started by itself is over.
  await details.getByRole('button', { name: 'Restore to this device' }).click(PATIENCE);
  await details
    .getByText(
      /^Restored [1-9]\d* keys? of the \d+ in the backup: \d+ new, \d+ already on this device\.$/
    )
    .waitFor(PATIENCE);
  await details.getByRole('button', { name: 'Close' }).click();

  // Recovery gets a new key, shown once.
  const recovery = settingRow(second, 'recovery');
  await recovery.getByRole('button', { name: 'Recovery key: Change' }).click();
  await second.getByRole('menuitemradio', { name: /^Replace the recovery key/ }).click();
  const change = second.getByTestId('change-recovery-key');
  await change.getByRole('button', { name: 'Continue' }).click();
  const newKey = change.getByTestId('recovery-key');
  await newKey.waitFor(PATIENCE);
  await change.getByText('Show', { exact: true }).click();
  const changedKey = (await newKey.innerText()).trim();
  assertKeyShape(changedKey, 'the new recovery key');
  assert.notEqual(digest(changedKey), digest(recoveryKey), 'the new key is not the old one');
  // The dialog goes on once the key is saved, copied or shown.
  await change.getByRole('button', { name: 'Download', exact: true }).click();
  await change.getByRole('button', { name: 'I Have Saved It' }).click();
  await change.waitFor({ state: 'detached', ...PATIENCE });

  // Deleting the message backup deletes the backup the user confirmed, and
  // nothing else. Another client replaces it while the dialog is open: the
  // delete deletes nothing, and shows the one there is now to confirm.
  const OTHER_KEY = '3f3HZ0yI1k1nNzpMmxGSmQ3ZRoaIvbkyXgsIQ8ADK2o';
  const defaultKey = await outside.getAccountData('m.secret_storage.default_key');
  await outside.setAccountData('m.key_backup', { enabled: false });
  const firstBackup = (await outside.get('/room_keys/version')).version;
  await (await backupDetails(second, PATIENCE)).getByRole('button', { name: 'Delete…' }).click();
  const deletion = second.locator('[data-testid="delete-message-backup"][data-phase="confirm"]');
  await deletion.getByText(`backup ${firstBackup}`, { exact: false }).waitFor(PATIENCE);
  await outside.del(`/room_keys/version/${firstBackup}`);
  const swapped = await outside.post('/room_keys/version', {
    algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
    auth_data: { public_key: OTHER_KEY, signatures: {} },
  });
  await pressSettled(deletion.getByRole('button', { name: 'Delete Backup' }));
  const changed = second.locator('[data-testid="delete-message-backup"][data-phase="changed"]');
  await changed.getByText(`backup ${swapped.version}`, { exact: false }).waitFor(PATIENCE);
  assert.equal((await outside.get('/room_keys/version')).version, swapped.version);

  // Confirmed again, it is deleted. Recovery, its key and the account's
  // backup setting stay as they were, and the setting is off: no device
  // makes a new backup.
  await pressSettled(changed.getByRole('button', { name: 'Delete Backup' }));
  const deleted = second.locator('[data-testid="delete-message-backup"][data-phase="deleted"]');
  await deleted
    .getByText('Deleted. Message backup is off, so no device makes a new one.')
    .waitFor(PATIENCE);
  await eventually(
    () =>
      outside.get('/room_keys/version').then(
        () => false,
        () => true
      ),
    PATIENCE
  );
  assert.deepEqual(await outside.getAccountData('m.secret_storage.default_key'), defaultKey);
  assert.deepEqual(await outside.getAccountData('m.key_backup'), { enabled: false });
  await deleted.getByText('Close', { exact: true }).click();
  await deleted.waitFor({ state: 'detached', ...PATIENCE });
  await recovery.getByText('Recovery key is set up').waitFor(PATIENCE);

  // With no backup, one is set up again with the recovery key.
  await backup.getByText('Message keys are not backed up').waitFor(PATIENCE);
  await backup.getByRole('button', { name: 'Set up the message backup' }).click();
  const setUp = second.getByTestId('set-up-message-backup');
  await setUp.locator('input[name="keyInput"]').fill(changedKey);
  await setUp.getByRole('button', { name: 'Set Up', exact: true }).click();
  await setUp.waitFor({ state: 'detached', ...PATIENCE });
  await backup.getByText('Message key backup is on').waitFor(PATIENCE);
  const ours = (await outside.get('/room_keys/version')).version;
  assert.notEqual(ours, firstBackup, 'a new backup');

  // Gone before it is deleted, there is nothing to delete.
  await (await backupDetails(second, PATIENCE)).getByRole('button', { name: 'Delete…' }).click();
  const again = second.locator('[data-testid="delete-message-backup"][data-phase="confirm"]');
  await again.getByText(`backup ${ours}`, { exact: false }).waitFor(PATIENCE);
  await outside.del(`/room_keys/version/${ours}`);
  await pressSettled(again.getByRole('button', { name: 'Delete Backup' }));
  const none = second.locator('[data-testid="delete-message-backup"][data-phase="none"]');
  await none.getByText('No message backup to delete.', { exact: false }).waitFor(PATIENCE);
  await none.getByText('Close', { exact: true }).click();
  await none.waitFor({ state: 'detached', ...PATIENCE });
  await backup.getByText('Message keys are not backed up').waitFor(PATIENCE);

  // A backup another device makes since is shown as soon as the page opens,
  // though nothing changed in this device's part. Its key is not this
  // device's, so it offers nothing to restore.
  const made = await outside.post('/room_keys/version', {
    algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
    auth_data: { public_key: OTHER_KEY, signatures: {} },
  });
  await openPage(second, 'Privacy', PATIENCE);
  await openPage(second, 'Devices & Encryption', PATIENCE);
  const another = await backupDetails(second, PATIENCE);
  await another.getByText(made.version, { exact: true }).waitFor(PATIENCE);
  await another.getByText('The key on this device can’t open this backup.').waitFor(PATIENCE);
  assert.equal(await another.getByRole('button', { name: 'Restore to this device' }).count(), 0);
  await second.keyboard.press('Escape');
  await another.waitFor({ state: 'detached', ...PATIENCE });

  if (provider) {
    // A homeserver that names an identity provider for the account's devices
    // (Continuwuity does): the page offers the provider's device dashboard,
    // and signing a device out opens its removal there.
    const pageAt = new URL(provider);
    await second
      .context()
      .route(`${pageAt.origin}/**`, (route) =>
        route.fulfill({ contentType: 'text/html', body: '<p>The identity provider</p>' })
      );
    const opened = async (click) => {
      const [page] = await Promise.all([second.context().waitForEvent('page', PATIENCE), click()]);
      await page.waitForURL((url) => url.origin === pageAt.origin, PATIENCE);
      const url = new URL(page.url());
      await page.close();
      return url;
    };
    const pageRow = settingsOf(second)
      .locator('div')
      .filter({ has: second.getByText('Manage devices on your homeserver', { exact: true }) })
      .filter({ has: second.getByRole('button', { name: 'Open', exact: true }) })
      .last();
    const dashboard = await opened(() =>
      pageRow.getByRole('button', { name: 'Open', exact: true }).click(PATIENCE)
    );
    assert.equal(dashboard.pathname, pageAt.pathname);
    assert.equal(dashboard.searchParams.get('action'), 'org.matrix.devices_list');
    // eslint-disable-next-line no-restricted-syntax
    for (const tile of [stranger, sibling]) {
      // eslint-disable-next-line no-await-in-loop
      const id = await tile.getAttribute('data-row');
      // eslint-disable-next-line no-await-in-loop
      const removal = await opened(() => tile.getByRole('button', { name: /^Log out / }).click());
      assert.equal(removal.pathname, pageAt.pathname);
      assert.equal(removal.searchParams.get('action'), 'org.matrix.device_delete');
      assert.equal(removal.searchParams.get('device_id'), id);
    }
    assert.equal(await settingsOf(second).getByText('Log out several devices').count(), 0);
    // The suite signs them out where the provider would.
    const ids = await others.evaluateAll((rows) => rows.map((row) => row.dataset.row));
    await signOutOutside(ids);
  } else {
    // Both other devices are signed out at once. A homeserver that asks who
    // is there gets the password: a wrong one is refused, the right one goes
    // through.
    const settings = settingsOf(second);
    await settings.getByRole('button', { name: 'Choose devices to log out' }).click(PATIENCE);
    for (const one of [stranger, sibling]) {
      // eslint-disable-next-line no-await-in-loop
      await one.getByText('Log out', { exact: true }).click();
    }
    await settings.getByRole('button', { name: 'Log out 2', exact: true }).click();
    const question = second.getByTestId('settings-question');
    await question.getByText('Log Out 2 Devices?').waitFor(PATIENCE);
    await question.getByRole('button', { name: 'Log out', exact: true }).click();
    const confirm = second.getByTestId('log-out-devices');
    const gone = eventually(async () => (await others.count()) === 0, PATIENCE);
    await Promise.race([confirm.waitFor(PATIENCE), gone]);
    asked = (await confirm.count()) > 0;
    if (asked) {
      const passwordInput = confirm.locator('input[name="passwordInput"]');
      await passwordInput.fill('not the password');
      await confirm.getByRole('button', { name: 'Log Out', exact: true }).click();
      await confirm.getByText('That is not your password.').waitFor(PATIENCE);
      await passwordInput.fill(accounts[0].password);
      await confirm.getByRole('button', { name: 'Log Out', exact: true }).click();
      await confirm.waitFor({ state: 'detached', ...PATIENCE });
    }
  }
  await eventually(async () => (await others.count()) === 0, PATIENCE);

  // The device that was signed out says the session ended and waits. "Log
  // in again" would keep what it stored; "Remove from This Device" deletes
  // it, says why, and is back at the login form.
  const waiting = first.getByTestId('session-ended');
  await waiting
    .getByText(/^You’ve been signed out of .+ on this device\. Sign in again to continue\.$/)
    .waitFor(PATIENCE);
  await waiting.getByRole('button', { name: 'Sign In Again' }).waitFor(PATIENCE);
  await pressSettled(waiting.getByRole('button', { name: 'Remove from This Device' }));
  const ended = first.getByTestId('session-left-notice');
  await ended.getByText('Signed Out', { exact: true }).waitFor(PATIENCE);
  await ended
    .getByText('from this device after the homeserver ended your session.')
    .waitFor(PATIENCE);
  await ended.getByRole('button', { name: 'OK' }).click();
  await first.locator('input[name="usernameInput"]').waitFor(PATIENCE);

  assert.deepEqual(errors, []);
};

const DAMAGED =
  'Your encryption identity on the homeserver is damaged, so this device cannot be verified with it.';

/** Unpadded base64, as Matrix writes keys and signatures. */
const base64 = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
/** Canonical JSON: keys sorted, no spaces. */
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
};
const ed25519 = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    public: base64(Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')),
  };
};

/**
 * A complete cross-signing identity of `userId` that does not validate: its
 * user-signing key carries a signature that the master key did not make.
 */
const brokenIdentity = (userId) => {
  const [master, selfSigning, userSigning, impostor] = [ed25519(), ed25519(), ed25519(), ed25519()];
  const masterId = `ed25519:${master.public}`;
  const key = (usage, of) => ({
    user_id: userId,
    usage: [usage],
    keys: { [`ed25519:${of.public}`]: of.public },
  });
  const signed = (object, by) => ({
    ...object,
    signatures: {
      [userId]: {
        [masterId]: base64(signWith(null, Buffer.from(canonical(object)), by.privateKey)),
      },
    },
  });
  return {
    master: key('master', master),
    selfSigning: signed(key('self_signing', selfSigning), master),
    userSigning: signed(key('user_signing', userSigning), impostor),
  };
};

/**
 * An account whose homeserver serves a complete cross-signing identity that
 * does not validate: a login is told so where the verification state shows,
 * and offered the reset, and nothing replaces the identity on its own. Once
 * the homeserver no longer serves it, the reset the notice offered is not
 * done. The broken identity is put into the homeserver's answers here (the
 * test homeservers refuse to store one), for this browser alone.
 */
const damaged = async () => {
  const account = accounts[1];
  const outside = await device(homeserver, account);
  const { userId } = outside;
  const broken = brokenIdentity(userId);
  let serveBroken = true;
  const page = await newDevice(account, async (context) => {
    // The backend in a dedicated worker, whose requests the browser lets the
    // suite see; a shared worker's it does not.
    await context.addInitScript(() => {
      delete window.SharedWorker;
    });
    await context.route('**/_matrix/client/v3/keys/query', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (serveBroken && route.request().postDataJSON()?.device_keys?.[userId]) {
        body.master_keys = { ...body.master_keys, [userId]: broken.master };
        body.self_signing_keys = { ...body.self_signing_keys, [userId]: broken.selfSigning };
        body.user_signing_keys = { ...body.user_signing_keys, [userId]: broken.userSigning };
      }
      await route.fulfill({ response, json: body });
    });
  });
  // Told once a second answer, half a minute later, still serves it: the
  // sign-in's prompt says so too, and is left for the sidebar.
  const prompt = signInPrompt(page);
  await prompt.getByText(DAMAGED, { exact: false }).waitFor({ timeout: 150_000 });
  await prompt.getByRole('button', { name: 'Reset', exact: true }).waitFor(PATIENCE);
  await continueForNow(page, PATIENCE);
  const tab = page.locator('[data-testid="recovery-tab"][data-need="damaged"]');
  await tab.waitFor({ timeout: 150_000 });
  await tab.click();
  const notice = page.getByTestId('identity-damaged');
  await notice.getByText(DAMAGED, { exact: false }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  // The existing reset, with its confirmation; left unconfirmed here.
  await page.getByText('Reset Device Verification').first().waitFor(PATIENCE);
  await page.keyboard.press('Escape');

  await openSettings(page, 'Devices & Encryption');
  const standing = settingRow(page, 'verified');
  const tile = standing.getByText(DAMAGED, { exact: false });
  await tile.waitFor(PATIENCE);
  await standing.getByRole('button', { name: 'Reset…', exact: true }).click();
  const resetDialog = page.getByTestId('reset-dialog');
  await resetDialog.getByRole('button', { name: 'Reset', exact: true }).click();

  // The homeserver stops serving the broken identity (here it has none) while
  // the reset is still open: it is not done. The dialog either goes by itself,
  // or the reset is refused when sent.
  serveBroken = false;
  const continueButton = resetDialog.getByRole('button', { name: 'Continue', exact: true });
  if (await continueButton.isVisible().catch(() => false)) {
    await continueButton.click().catch(() => undefined);
  }
  const refused = page.getByText('no longer reported as damaged', { exact: false });
  await refused.or(resetDialog).first().waitFor(PATIENCE);
  await Promise.race([
    refused.waitFor(PATIENCE),
    resetDialog.waitFor({ state: 'detached', ...PATIENCE }),
  ]);
  // And the warning goes.
  await tile.waitFor({ state: 'detached', timeout: 150_000 });

  // Nothing was put on the homeserver: it still has no identity of the
  // account.
  const served = await outside.post('/keys/query', { device_keys: { [userId]: [] } });
  assert.equal(served.master_keys?.[userId], undefined, 'an identity was uploaded');
  assert.deepEqual(errors, []);
};

/**
 * An account whose identity was not set up at its first sign-in (the
 * homeserver refused that upload) sets it up from the sidebar: the dialog
 * shows the new Recovery Key and stays until the user says it is saved,
 * although the device is verified as soon as the identity is in place.
 */
const firstSetupFromSidebar = async () => {
  const account = accounts[2];
  let refused = 0;
  const page = await newDevice(account, async (context) => {
    // The backend in a dedicated worker, whose requests the browser lets the
    // suite see; a shared worker's it does not.
    await context.addInitScript(() => {
      delete window.SharedWorker;
    });
    await context.route('**/_matrix/client/v3/keys/device_signing/upload', async (route) => {
      if (refused > 0) {
        await route.continue();
        return;
      }
      refused += 1;
      await route.fulfill({
        status: 403,
        json: { errcode: 'M_FORBIDDEN', error: 'refused by the test' },
      });
    });
  });
  // The sign-in's prompt offers the setup too; it is left for the sidebar.
  await signInPrompt(page).getByTestId('first-setup-start').waitFor({ timeout: 90_000 });
  assert.equal(refused, 1, 'the sign-in tried to set the identity up');
  await continueForNow(page, PATIENCE);
  const tab = page.locator('[data-testid="recovery-tab"][data-need="unverified"]');
  await tab.click(PATIENCE);
  await page.getByTestId('first-setup').getByTestId('first-setup-start').click();
  const dialog = page.getByTestId('reset-dialog');
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click(PATIENCE);
  // Where the homeserver asks for the password, it is given.
  const keyPhase = page.locator('[data-testid="reset-dialog"][data-phase="key"]');
  const passwordPhase = page.locator('[data-testid="reset-dialog"][data-phase="password"]');
  const messageKeys = page.getByTestId('message-keys-dialog');
  await keyPhase.or(passwordPhase).or(messageKeys).first().waitFor(PATIENCE);
  assert.equal(
    await messageKeys.count(),
    0,
    'the setup dialog went before it showed the new key, and Message Keys took its place'
  );
  if (await passwordPhase.isVisible()) {
    await passwordPhase.locator('input[name="passwordInput"]').fill(account.password);
    await passwordPhase.getByRole('button', { name: 'Reset', exact: true }).click();
  }
  // The device is verified once the identity is in place, and the dialog
  // still shows the new key.
  await keyPhase.getByTestId('recovery-key').waitFor(PATIENCE);
  await page.locator('[data-testid="recovery-tab"][data-need="unverified"]').waitFor({
    state: 'detached',
    ...PATIENCE,
  });
  await page.waitForTimeout(2_000);
  assert.equal(await page.getByTestId('message-keys-dialog').count(), 0);
  await keyPhase.getByText('Show', { exact: true }).click();
  assertKeyShape((await keyPhase.getByTestId('recovery-key').innerText()).trim(), 'the new key');
  await keyPhase.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  await keyPhase.waitFor({ state: 'detached', ...PATIENCE });
  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
    if (accounts.length > 1) await damaged();
    else console.log('note: one account only; the damaged identity step was skipped');
    if (accounts.length > 2) await firstSetupFromSidebar();
    else console.log('note: fewer than three accounts; the first setup step was skipped');
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    const texts = await Promise.all(
      pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => ''))
    );
    pages.forEach((page, index) => {
      console.error(['URL', page.url()].join(': '));
      console.error(['PAGE', redact(texts[index].slice(0, 1200))].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', redact(JSON.stringify(errors))].join(': '));
    console.error(['CONSOLE', ...lines.map(redact)].join(' | '));
    if (error instanceof Error) {
      error.message = redact(error.message);
      if (error.stack) error.stack = redact(error.stack);
    }
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      setup: true,
      verify: true,
      history: true,
      devices: true,
      backup: true,
      changeKey: true,
      deleteBackup: true,
      password: asked,
      damaged: accounts.length > 1,
      firstSetup: accounts.length > 2,
    })
  );
} finally {
  await browser.close();
}
