// What the settings' Devices & Encryption page sends the backend: every command of the page and of
// the dialogs behind it, with its exact parameters and how often, on the mock
// backend (`device-settings.harness.tsx`). Run it through
// `node tests/harness-suites.mjs device-settings`, or with a dev server:
//
//   DEVICE_SETTINGS_TEST_URL=http://127.0.0.1:8099 node tests/device-settings.browser.mjs
//
// DEVICE_SETTINGS_ONLY runs the checks whose names contain it. How a control
// is found is in `controls` alone: the checks below it name what is done and
// what is sent.

import assert from 'node:assert/strict';
import { text } from 'node:stream/consumers';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const base = process.env.DEVICE_SETTINGS_TEST_URL ?? 'http://127.0.0.1:8099';
const browserName = process.env.DEVICE_SETTINGS_TEST_BROWSER ?? 'msedge';
const PATIENCE = { timeout: 15_000 };
const PASSWORD = 'the account password';

/** Where the page has each control, and how it is worked. */
const controls = (page) => {
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const press = (within, name) => button(within, name).click(PATIENCE);
  /** A row says the ID only opened; each device's name has it here. */
  const nameOf = (id) => `Device ${id}`;
  const setting = (id) => page.locator(`[data-setting="${id}"]`);
  const dialog = page.getByRole('dialog');
  const exporting = page.getByTestId('export-keys');
  const importing = page.getByTestId('import-keys');
  const backup = page.getByTestId('message-backup');
  const deviceName = () => page.getByRole('textbox', { name: /^Name of / });
  const pick = (id) => press(page, `Log out ${nameOf(id)}`);
  const recoveryMenu = async (name) => {
    await setting('recovery')
      .getByRole('button', { name: /^Recovery key/ })
      .click(PATIENCE);
    await page.getByRole('menuitemradio', { name }).click(PATIENCE);
  };
  return {
    says: (text) => page.getByText(text, { exact: false }).first().waitFor(PATIENCE),
    ready: () => button(page, 'Choose devices to log out').waitFor(PATIENCE),
    openRename: (id) => press(page, `Name and details of ${nameOf(id)}`),
    typeDeviceName: (name) => deviceName().fill(name, PATIENCE),
    typedDeviceName: () => deviceName().inputValue(),
    saveDeviceName: () => deviceName().press('Enter', PATIENCE),
    renameClosed: () => deviceName().waitFor({ state: 'detached', ...PATIENCE }),
    verifyDevice: (id) => press(page, `Verify ${nameOf(id)}`),
    chooseDevices: () => press(page, 'Choose devices to log out'),
    pickForSignOut: pick,
    keepDevice: pick,
    signOutPicked: async () => {
      await page.getByRole('button', { name: /^Log out \d+$/ }).click(PATIENCE);
      await press(page.getByTestId('settings-question'), 'Log out');
    },
    signOutOver: () => button(page, 'Cancel').waitFor({ state: 'detached', ...PATIENCE }),
    /** The homeserver's question for the password, whatever asked for it. */
    answerPassword: async (password) => {
      await page.locator('input[name="passwordInput"]').last().fill(password, PATIENCE);
      await page.keyboard.press('Enter');
    },
    giveUpPassword: async () => {
      await page.getByText('asks for your password', { exact: false }).waitFor(PATIENCE);
      await page.keyboard.press('Escape');
    },
    readDevicesAgain: () => press(page, 'Try again'),
    openBackup: () => press(setting('backup'), 'Details of the message backup'),
    backupRead: (version) => backup.getByText(version, { exact: true }).waitFor(PATIENCE),
    canRestoreBackup: async () => (await button(backup, 'Restore to this device').count()) > 0,
    restoreBackup: () => press(backup, 'Restore to this device'),
    closeBackup: () => press(backup, 'Close'),
    openBackupSetup: () => press(setting('backup'), 'Set up the message backup'),
    sendBackupSetup: () => press(dialog, 'Set Up'),
    startVerification: () => press(setting('verified'), 'Verify this device'),
    /** The field of the Recovery Key, in the dialog that asks for it. */
    typeRecoveryKey: (key) => dialog.locator('input[name="keyInput"]').fill(key, PATIENCE),
    sendRecoveryKey: () => press(dialog, 'Verify'),
    askAnotherDevice: () => press(dialog, 'Use Another Device'),
    openRecoverySetup: () => press(setting('recovery'), 'Set up a recovery key'),
    openKeyChange: () => recoveryMenu(/^Replace the recovery key/),
    openReset: () => recoveryMenu(/^Reset your identity/),
    openDamagedReset: () => press(setting('verified'), 'Reset…'),
    confirmReset: () => press(dialog, 'Reset'),
    openFirstSetup: async () => {
      await press(setting('verified'), 'Verify this device');
      await press(dialog, 'Set Up');
    },
    /** Goes on with a new Recovery Key, with a passphrase when one is given. */
    makeKey: async (passphrase) => {
      const field = dialog.locator('input[name="passphraseInput"]');
      await field.fill(passphrase, PATIENCE);
      await press(dialog, 'Continue');
    },
    showKey: () => press(dialog, 'Show'),
    downloadKey: () => press(dialog, 'Download'),
    keySaved: () => press(dialog, 'I Have Saved It'),
    canGoOn: () => button(dialog, 'I Have Saved It').isEnabled(PATIENCE),
    keepOldKey: () => press(dialog, 'Keep My Old Key'),
    keyLater: () => press(dialog, 'Not Now'),
    discardKey: () => press(dialog, 'Discard the New Key'),
    dialogGone: () => dialog.waitFor({ state: 'detached', ...PATIENCE }),
    openExport: () => press(page, 'Export message keys'),
    typeExportPasswords: async (password, again) => {
      await exporting.getByLabel('New password').fill(password);
      await exporting.getByLabel('Confirm password').fill(again);
    },
    exportPassword: () => exporting.getByLabel('New password').inputValue(),
    sendExport: () => press(exporting, 'Export'),
    exportSaved: () => exporting.getByText('Saved.', { exact: true }).waitFor(PATIENCE),
    pickImport: async (name, content) => {
      await press(page, 'Import message keys');
      const chooser = page.waitForEvent('filechooser', PATIENCE);
      await press(importing, 'Choose a file');
      const buffer = Buffer.from(content, 'utf8');
      await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer });
    },
    sendImport: async (password) => {
      await importing.getByLabel('File password').fill(password, PATIENCE);
      await press(importing, 'Import');
    },
    inVerification: (name) => pressSettled(button(dialog, name), PATIENCE),
  };
};

/** What the page reads by itself; everything else it sends is the user's doing. */
const READS = new Set(['crypto.backupInfo', 'devices.accountManagement', 'devices.linkSupport']);

const browser = await openHarnessBrowser(browserName);
const errors = [];

/** The page as `query` opens it, on a device with or without a camera. */
const open = async ({ query = '', camera = false } = {}) => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 1000 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript((has) => {
    // Of the kind, not of this one: WebKit forgets what is set on it alone.
    Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices), 'enumerateDevices', {
      configurable: true,
      value: async () => (has ? [{ kind: 'videoinput' }] : [{ kind: 'audioinput' }]),
    });
  }, camera);
  await page.goto(`${base}/tests/device-settings.html${query}`);
  await page.waitForFunction(() => window.deviceSettings, null, PATIENCE);
  const ui = controls(page);
  await ui.ready();
  let seen = 0;
  /** What the page sent since the last look, once `count` of it are there. */
  const sent = async (count = 1) => {
    await page.waitForFunction(
      ([from, wanted, reads]) =>
        window.mockBackend.calls().filter(({ method }) => !reads.includes(method)).length >=
        from + wanted,
      /** @type {const} */ ([seen, count, [...READS]]),
      PATIENCE
    );
    // One too many would follow at once.
    await page.waitForTimeout(60);
    const calls = await page.evaluate(() => window.mockBackend.calls());
    const own = calls.filter(({ method }) => !READS.has(method));
    assert.ok(own.every(({ account }) => account === '@me:example.org'));
    const fresh = own.slice(seen).map(({ method, params }) => [method, params]);
    seen = own.length;
    return fresh;
  };
  const nothing = async (what) => assert.deepEqual(await sent(0), [], what);
  const run = (method, ...args) =>
    page.evaluate(([name, values]) => window.deviceSettings[name](...values), [method, args]);
  const replies = () => page.evaluate(() => window.mockBackend.replies());
  const reads = (method) =>
    page.evaluate(
      (name) => window.mockBackend.calls().filter((call) => call.method === name),
      method
    );
  const done = async () => {
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    await page.close();
  };
  return { page, ui, sent, nothing, run, replies, reads, done };
};

/** The checks, each on a page of its own. */
const CHECKS = {
  'a device is renamed once, by its trimmed name': async () => {
    const { ui, sent, nothing, run, done } = await open();
    await ui.openRename('PHONE');
    await ui.saveDeviceName();
    await nothing('the name it has already is not sent');
    await ui.typeDeviceName('   ');
    await ui.saveDeviceName();
    await nothing('a blank name is not sent');
    await run('fail', 'devices.rename', 'matrix', 'The name is refused.');
    await ui.typeDeviceName('  My  phone ');
    await ui.saveDeviceName();
    const rename = ['devices.rename', { deviceId: 'PHONE', displayName: 'My  phone' }];
    assert.deepEqual(await sent(), [rename]);
    await ui.says('The name is refused.');
    assert.equal(await ui.typedDeviceName(), '  My  phone ', 'what was typed stays');
    await run('fail', 'devices.rename');
    await ui.saveDeviceName();
    assert.deepEqual(await sent(), [rename]);
    await ui.renameClosed();
    await ui.says('My  phone');
    await ui.openRename('MOCKDEVICE');
    await ui.typeDeviceName('This one');
    await ui.saveDeviceName();
    assert.deepEqual(await sent(), [
      ['devices.rename', { deviceId: 'MOCKDEVICE', displayName: 'This one' }],
    ]);
    await done();
  },

  'another device is asked to verify, alone': async () => {
    const ask = async (camera) => {
      const { ui, sent, run, done } = await open({ camera });
      await run('device', 'TABLET', { verified: false });
      await ui.verifyDevice('TABLET');
      assert.deepEqual(await sent(), [
        ['crypto.requestDeviceVerification', { deviceId: 'TABLET', canScan: camera }],
      ]);
      await done();
    };
    await ask(false);
    await ask(true);
  },

  'the picked devices are signed out in one request, with the password': async () => {
    const { ui, sent, nothing, replies, reads, done } = await open();
    assert.deepEqual(
      (await reads('devices.accountManagement')).map(({ params }) => params),
      [{ deviceIds: ['LAPTOP', 'PHONE', 'TABLET'] }],
      'the pages of a provider are asked for once, for the other devices'
    );
    await ui.chooseDevices();
    await ui.pickForSignOut('TABLET');
    await ui.pickForSignOut('LAPTOP');
    await ui.pickForSignOut('PHONE');
    await ui.keepDevice('LAPTOP');
    await nothing('picking sends nothing');
    await ui.signOutPicked();
    const request = ['devices.delete', { deviceIds: ['PHONE', 'TABLET'] }];
    assert.deepEqual(await sent(), [request]);
    await ui.giveUpPassword();
    await ui.dialogGone();
    assert.deepEqual(await replies(), [null], 'giving up sends no password');
    await nothing('and asks for nothing more');
    await ui.signOutPicked();
    assert.deepEqual(await sent(), [request]);
    await ui.answerPassword('wrong');
    await ui.says('That is not your password.');
    await ui.answerPassword(PASSWORD);
    await ui.signOutOver();
    assert.deepEqual((await replies()).slice(1), [
      { stage: 'm.login.password', password: 'wrong' },
      { stage: 'm.login.password', password: PASSWORD },
    ]);
    await nothing('one request, however often the password is asked for');
    await done();
  },

  'a device list that failed is read again on request': async () => {
    const { ui, sent, nothing, run, done } = await open();
    await run('devicesStatus', 'error');
    await ui.says('Dirac could not read the list of your devices');
    await nothing('not by itself');
    await ui.readDevicesAgain();
    assert.deepEqual(await sent(), [['devices.refresh', {}]]);
    await done();
  },

  'the backup is read again as it is opened, and restored only when its key fits': async () => {
    const { ui, sent, nothing, run, reads, done } = await open();
    const atFirst = (await reads('crypto.backupInfo')).length;
    assert.ok(atFirst > 0);
    await run('backupInfo', { version: '8', keyMatches: false });
    await ui.openBackup();
    await ui.backupRead('8');
    assert.equal((await reads('crypto.backupInfo')).length, atFirst + 1);
    assert.equal(await ui.canRestoreBackup(), false, 'this device has no key for that backup');
    await ui.closeBackup();
    await run('backupInfo', { version: '9', keyMatches: true });
    await ui.openBackup();
    await ui.backupRead('9');
    await nothing('reading the backup restores nothing');
    await ui.restoreBackup();
    assert.deepEqual(await sent(), [['crypto.restoreBackup', {}]]);
    await ui.says('Restored 2 keys of the 3 in the backup: 1 new, 1 already on this device.');
    await ui.says('1 key could not be read.');
    await done();
  },

  'a new message backup takes the recovery key as typed': async () => {
    const { ui, sent, run, done } = await open();
    await run('backupInfo', { version: null, count: null, keyMatches: null, trusted: null });
    await run('keyBackup', { state: 'unknown' });
    await ui.openBackupSetup();
    await run('fail', 'crypto.setUpBackup', 'bad_request', 'That key does not fit.');
    await ui.typeRecoveryKey(' EsT1 key ');
    await ui.sendBackupSetup();
    const request = ['crypto.setUpBackup', { key: ' EsT1 key ' }];
    assert.deepEqual(await sent(), [request]);
    await ui.says('That key does not fit.');
    await run('fail', 'crypto.setUpBackup');
    await ui.sendBackupSetup();
    assert.deepEqual(await sent(), [request]);
    await ui.dialogGone();
    await done();
  },

  'this device is verified with the recovery key as typed, or with another device': async () => {
    const { ui, sent, nothing, run, done } = await open();
    await run('session', { verified: false, recovery: 'incomplete' });
    await ui.startVerification();
    await ui.typeRecoveryKey('   ');
    await ui.sendRecoveryKey();
    await nothing('a blank key is not sent');
    await run('fail', 'crypto.recover', 'bad_request');
    await ui.typeRecoveryKey(' a passphrase ');
    await ui.sendRecoveryKey();
    assert.deepEqual(await sent(), [['crypto.recover', { key: ' a passphrase ' }]]);
    await ui.says('That is not the recovery key or passphrase of this account.');
    await ui.askAnotherDevice();
    assert.deepEqual(await sent(), [['verification.request', { canScan: false }]]);
    await ui.dialogGone();
    await done();
  },

  'recovery is set up with the passphrase as typed, or without one': async () => {
    const { ui, sent, nothing, run, done } = await open();
    await run('session', { recovery: 'disabled' });
    await ui.openRecoverySetup();
    await ui.makeKey('   ');
    await ui.says('A passphrase can’t contain only spaces.');
    await nothing('a passphrase of spaces is not sent');
    await ui.makeKey(' two words ');
    assert.deepEqual(await sent(), [['crypto.enableRecovery', { passphrase: ' two words ' }]]);
    assert.equal(await ui.canGoOn(), false, 'the key has to be kept first');
    await ui.showKey();
    await ui.keySaved();
    await ui.dialogGone();
    await nothing('a key that is in place already needs no word that it is kept');
    await ui.openRecoverySetup();
    await ui.makeKey('');
    assert.deepEqual(await sent(), [['crypto.enableRecovery', {}]]);
    await done();
  },

  'a new recovery key takes the old one’s place only once it is saved': async () => {
    const { page, ui, sent, nothing, run, done } = await open();
    await ui.openKeyChange();
    await ui.makeKey('next one');
    assert.deepEqual(await sent(), [['crypto.changeRecoveryKey', { passphrase: 'next one' }]]);
    await ui.keepOldKey();
    assert.deepEqual(await sent(), [['crypto.dropRecoveryKey', { change: 'change-1' }]]);
    await ui.dialogGone();
    await ui.openKeyChange();
    await ui.makeKey('');
    assert.deepEqual(await sent(), [['crypto.changeRecoveryKey', {}]]);
    const download = page.waitForEvent('download', PATIENCE);
    await ui.downloadKey();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'recovery-key.txt');
    assert.equal(await text(await file.createReadStream()), 'made UP next');
    await nothing('a saved file alone puts no key in place');
    await run('fail', 'crypto.keepRecoveryKey', 'network', 'No answer.');
    await ui.keySaved();
    await ui.says('No answer. Your old Recovery Key still works; try again.');
    await run('fail', 'crypto.keepRecoveryKey');
    await ui.keySaved();
    const keep = ['crypto.keepRecoveryKey', { change: 'change-1' }];
    assert.deepEqual(await sent(2), [keep, keep]);
    await ui.dialogGone();
    await done();
  },

  'a reset asks for the password, and its key is kept, left waiting or discarded': async () => {
    const { ui, sent, nothing, replies, done } = await open();
    await ui.openReset();
    await ui.confirmReset();
    await nothing('the warning alone changes nothing');
    await ui.makeKey(' after the reset');
    const reset = [
      'crypto.resetIdentity',
      { passphrase: ' after the reset', onlyIfDamaged: false },
    ];
    assert.deepEqual(await sent(), [reset]);
    await ui.giveUpPassword();
    await ui.dialogGone();
    assert.deepEqual(await replies(), [null]);
    await ui.openReset();
    await ui.confirmReset();
    await ui.makeKey('');
    await ui.answerPassword(PASSWORD);
    await ui.says('Your old Recovery Key stops working once you save the new one.');
    assert.deepEqual((await replies())[1], { stage: 'm.login.password', password: PASSWORD });
    assert.deepEqual(await sent(), [['crypto.resetIdentity', { onlyIfDamaged: false }]]);
    await ui.keyLater();
    await ui.dialogGone();
    await nothing('Not Now leaves the key waiting');
    await ui.openReset();
    await ui.confirmReset();
    await ui.makeKey('');
    await ui.answerPassword(PASSWORD);
    await ui.discardKey();
    assert.deepEqual(await sent(), [['crypto.resetIdentity', { onlyIfDamaged: false }]]);
    await ui.says('Discard the new');
    await ui.discardKey();
    assert.deepEqual(await sent(), [['crypto.dropRecoveryKey', { change: 'reset-1' }]]);
    await ui.dialogGone();
    await done();
  },

  'a damaged identity is reset only while it is damaged': async () => {
    const { ui, sent, run, done } = await open();
    await run('session', { verified: false, identityDamaged: true });
    await ui.openDamagedReset();
    await ui.confirmReset();
    await ui.makeKey('');
    assert.deepEqual(await sent(), [['crypto.resetIdentity', { onlyIfDamaged: true }]]);
    await done();
  },

  'the first identity of an account is asked for as such': async () => {
    const { ui, sent, run, done } = await open();
    await run('session', { verified: false, recovery: 'disabled', identityMissing: true });
    await ui.openFirstSetup();
    await ui.makeKey('');
    assert.deepEqual(await sent(), [
      ['crypto.resetIdentity', { onlyIfDamaged: false, firstSetup: true }],
    ]);
    await done();
  },

  'exported keys are asked for with the password and saved as a file': async () => {
    const { page, ui, sent, nothing, run, done } = await open();
    await ui.openExport();
    await ui.typeExportPasswords('one', 'other');
    await ui.sendExport();
    await nothing('two passwords that differ export nothing');
    await run('fail', 'crypto.exportKeys', 'timeout');
    await ui.typeExportPasswords(' one ', ' one ');
    await ui.sendExport();
    assert.deepEqual(await sent(), [['crypto.exportKeys', { passphrase: ' one ' }]]);
    await ui.says('This took too long and was stopped. Try again.');
    assert.equal(await ui.exportPassword(), ' one ', 'the password stays for another try');
    await run('fail', 'crypto.exportKeys');
    const download = page.waitForEvent('download', PATIENCE);
    await ui.sendExport();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'dirac-keys.txt');
    assert.equal(await text(await file.createReadStream()), 'the exported keys');
    assert.deepEqual(await sent(), [['crypto.exportKeys', { passphrase: ' one ' }]]);
    assert.equal(await ui.exportPassword(), '');
    await done();
  },

  'in the app the exported keys go to a file the page never reads': async () => {
    const { ui, sent, run, done } = await open({ query: '?app' });
    await ui.openExport();
    await ui.typeExportPasswords('one', 'one');
    await run('nativeSaves', 'dismissed');
    await ui.sendExport();
    const request = ['crypto.exportKeys', { passphrase: 'one', into: { id: 'reserved-1' } }];
    assert.deepEqual(await sent(), [request]);
    assert.equal(await ui.exportPassword(), 'one', 'closing the Save dialog keeps the password');
    await run('nativeSaves', 'saved');
    await ui.sendExport();
    await ui.exportSaved();
    assert.deepEqual(await sent(), [request]);
    const saves = (await run('nativeCalls')).filter(({ cmd }) => cmd === 'save');
    const save = { staged: 'reserved-1', name: 'dirac-keys.txt', destination: 'ask', secret: true };
    assert.deepEqual(
      saves.map(({ args }) => args),
      [save, save]
    );
    await done();
  },

  'imported keys are handed over as the picked file, anew for each try': async () => {
    const { ui, sent, nothing, run, done } = await open();
    await ui.pickImport('keys.txt', 'the text of the file');
    await nothing('picking a file imports nothing');
    await run('fail', 'crypto.importKeys', 'bad_request', 'wrong passphrase');
    await ui.sendImport('first');
    await ui.says('The file password is incorrect');
    await run('fail', 'crypto.importKeys', 'bad_request', 'no export');
    await ui.sendImport('second');
    await ui.says('This file is not an export of message keys.');
    await run('fail', 'crypto.importKeys');
    await ui.sendImport(' third ');
    await ui.says('Imported 2 new keys of 5 in the file.');
    const requests = await sent(3);
    assert.deepEqual(
      requests.map(([method, { passphrase }]) => [method, passphrase]),
      [
        ['crypto.importKeys', 'first'],
        ['crypto.importKeys', 'second'],
        ['crypto.importKeys', ' third '],
      ]
    );
    const files = requests.map(([, { file }]) => file.id);
    assert.equal(new Set(files).size, 3, 'a file handed over is used once');
    assert.deepEqual(
      await run('imported'),
      files.map((id) => ({ id, text: 'the text of the file' }))
    );
    await done();
  },

  'the steps of a verification name the one that is shown': async () => {
    const { ui, sent, run, done } = await open();
    const shown = (phase, extra = {}) =>
      run('verification', {
        flowId: 'flow-1',
        incoming: true,
        otherUserId: '@me:example.org',
        otherDeviceId: 'PHONE',
        phase,
        canScan: false,
        cancelledHere: false,
        keysMismatched: false,
        deviceVerified: false,
        crossed: false,
        expired: false,
        ...extra,
      });
    await shown('requested');
    await ui.inVerification('Accept');
    assert.deepEqual(await sent(), [['verification.accept', { flowId: 'flow-1', canScan: false }]]);
    await ui.inVerification('Decline');
    assert.deepEqual(await sent(), [
      ['verification.cancel', { flowId: 'flow-1', mismatch: false }],
    ]);
    await shown('ready', { qrCode: { width: 1, modules: '1' } });
    await ui.inVerification('Compare Emoji Instead');
    assert.deepEqual(await sent(), [['verification.startSas', { flowId: 'flow-1' }]]);
    await shown('compare', { emojis: [{ symbol: '🐶', description: 'Dog' }] });
    await ui.inVerification('They Match');
    assert.deepEqual(await sent(), [['verification.confirm', { flowId: 'flow-1' }]]);
    await ui.inVerification('They Do Not Match');
    assert.deepEqual(await sent(), [['verification.cancel', { flowId: 'flow-1', mismatch: true }]]);
    await run('session', { verified: false, recovery: 'incomplete' });
    await shown('requested', { flowId: 'flow-2', incoming: false });
    await ui.inVerification('Ask Again');
    assert.deepEqual(await sent(), [
      ['verification.request', { canScan: false, replaces: 'flow-2' }],
    ]);
    await done();
  },
};

try {
  const failed = [];
  // Several pages at once: each check has a page and a backend of its own.
  const names = Object.keys(CHECKS).filter(
    (name) => !process.env.DEVICE_SETTINGS_ONLY || name.includes(process.env.DEVICE_SETTINGS_ONLY)
  );
  const worker = async () => {
    for (let name = names.shift(); name !== undefined; name = names.shift()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await CHECKS[name]();
        console.log(`ok: ${name}`);
      } catch (error) {
        failed.push(name);
        console.error(`FAILED: ${name}\n${error.stack}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  assert.deepEqual(failed, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
