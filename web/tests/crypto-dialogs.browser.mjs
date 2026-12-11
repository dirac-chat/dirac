// The verification dialog and the recovery dialogs in the orderings a live
// homeserver cannot be made to show on demand. The harness
// (`crypto-dialogs.harness.tsx`) plays the backend and holds each answer
// until this suite gives it, so that the stream can change in between:
//
// - an answer to one verification that arrives once another one is shown,
//   or once the session was signed out and in again, neither shows its
//   failure nor is tried again on the new one;
// - asking again a device asked alone asks it, and no other;
// - the failed answer to a scanned code is offered again in any view of the
//   verification, from what the backend tells;
// - a cancel that ended the verification here but did not reach the other
//   side says so and can be sent again; one that ended by taking too long
//   is shown, not hidden;
// - Try Again on a reset the homeserver never confirmed cancels exactly the
//   reset shown, and starts over only once that worked;
// - a staged key that could not be read is read again, not replaced by a new
//   one, the dialog can be closed while it is, and discarding a key another
//   window saved says it is the key in use;
// - a backup whose key cannot be read is not offered for deletion, nor is
//   one the dialog could not read again after a failed delete;
// - the Devices page offers the identity provider's device dashboard, and
//   signs a device out at the provider, only when the backend gives the
//   provider's pages; without them devices are signed out here.
//
// Needs no homeserver.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base =
  process.env.CRYPTO_DIALOGS_TEST_URL ?? process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8099';
const engines = { chromium, firefox, webkit };
const browserName =
  process.env.CRYPTO_DIALOGS_TEST_BROWSER ?? process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const PATIENCE = { timeout: 10_000 };
// The rail gives verification and device lookups time to settle on sign-in.
const RAIL_PATIENCE = { timeout: 20_000 };
const NETWORK = { code: 'network', message: 'no answer' };

/** A verification as the backend shows it. */
const shown = (fields) => ({
  incoming: false,
  otherUserId: '@me:example.org',
  otherDeviceId: 'OTHERDEVICE',
  phase: 'requested',
  canScan: false,
  cancelledHere: false,
  keysMismatched: false,
  deviceVerified: false,
  crossed: false,
  ...fields,
});

const errors = [];
const pages = [];
const open = async (view, { clock = false } = {}) => {
  const page = await browser.newPage();
  pages.push(page);
  page.on('pageerror', (error) => errors.push(error.message));
  // Before the page loads, so that every timer of the page runs on it.
  if (clock) await page.clock.install();
  await page.goto(`${base}/tests/crypto-dialogs.html?view=${view}`);
  await page.waitForFunction(() => window.cryptoDialogs !== undefined);
  return page;
};
/** Waits until a call of `method` waits for its answer. */
const waitingFor = (page, method, count = 1) =>
  page.waitForFunction(
    ([name, n]) => window.cryptoDialogs.waiting(name) === n,
    [method, count],
    PATIENCE
  );
const answer = (page, method, value, error) =>
  page.evaluate(
    ([name, v, e]) => window.cryptoDialogs.answer(name, v, e ?? undefined),
    [method, value ?? null, error ?? null]
  );
const callsOf = async (page, method) =>
  (await page.evaluate(() => window.mockBackend.calls()))
    .filter((call) => call.method === method)
    .map((call) => call.params);
const show = (page, verification) =>
  page.evaluate((v) => window.cryptoDialogs.show(v), verification);

try {
  // --- An answer for a verification no longer shown.
  const verify = await open('verification');
  await show(verify, shown({ flowId: 'flow-a', incoming: true }));
  await verify.getByRole('button', { name: 'Accept' }).click();
  await waitingFor(verify, 'verification.accept');
  // Another window's request replaces it meanwhile, and only then does the
  // first accept fail.
  await show(verify, shown({ flowId: 'flow-b', incoming: true, otherDeviceId: 'SECONDDEVICE' }));
  await verify.getByText('SECONDDEVICE').waitFor(PATIENCE);
  await answer(verify, 'verification.accept', null, NETWORK);
  await verify.waitForFunction(() => window.mockBackend.answered() > 0);
  // Rendered with the answer in.
  await verify.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  );
  assert.equal(await verify.getByTestId('verification-failure').count(), 0);
  // The new request is not busy with the old one's answer, and accepting it
  // names it.
  await verify.getByRole('button', { name: 'Accept' }).click(PATIENCE);
  await waitingFor(verify, 'verification.accept');
  await answer(verify, 'verification.accept', null);
  assert.deepEqual(
    (await callsOf(verify, 'verification.accept')).map((params) => params.flowId),
    ['flow-a', 'flow-b']
  );

  // --- Signing out while an answer is held, and in again: the old answer
  // shows nothing in the new session, even for a request with the same ID,
  // and is not tried again there.
  const relogin = await open('verification');
  await show(relogin, shown({ flowId: 'flow-s', incoming: true }));
  await relogin.getByRole('button', { name: 'Accept' }).click(PATIENCE);
  await waitingFor(relogin, 'verification.accept');
  await relogin.evaluate(() => window.cryptoDialogs.replaceSession());
  await show(relogin, shown({ flowId: 'flow-s', incoming: true }));
  await relogin.getByRole('button', { name: 'Accept' }).waitFor(PATIENCE);
  await answer(relogin, 'verification.accept', null, NETWORK);
  await relogin.waitForFunction(() => window.mockBackend.answered() > 0);
  await relogin.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  );
  assert.equal(await relogin.getByTestId('verification-failure').count(), 0);
  assert.equal(await relogin.getByRole('button', { name: 'Try Again' }).count(), 0);
  assert.equal(await relogin.getByRole('button', { name: 'Accept' }).isEnabled(), true);
  assert.equal((await callsOf(relogin, 'verification.accept')).length, 1);

  // --- Asking again a device that was asked alone.
  await show(verify, shown({ flowId: 'flow-c', askedDevice: 'ASKEDDEVICE' }));
  await verify.getByRole('button', { name: 'Ask Again' }).click(PATIENCE);
  await waitingFor(verify, 'crypto.requestDeviceVerification');
  await answer(verify, 'crypto.requestDeviceVerification', null);
  const askedAgain = await callsOf(verify, 'crypto.requestDeviceVerification');
  assert.deepEqual(
    askedAgain.map(({ deviceId, replaces }) => ({ deviceId, replaces })),
    [{ deviceId: 'ASKEDDEVICE', replaces: 'flow-c' }]
  );
  assert.deepEqual(await callsOf(verify, 'verification.request'), []);

  // --- A scanned code whose answer did not reach the other side, as the
  // backend tells every view of the verification: a view that did not scan
  // the code offers Try Again too, which sends the answer again for the flow.
  const elsewhere = await open('verification');
  await show(
    elsewhere,
    shown({ flowId: 'flow-q', phase: 'confirmed', scanned: 'theirs', answerFailed: 'no answer' })
  );
  await elsewhere
    .getByTestId('verification-answer-failure')
    .getByText('Could not reach the other device')
    .waitFor(PATIENCE);
  await elsewhere.getByTestId('verification-answer-again').click();
  await waitingFor(elsewhere, 'verification.scan');
  await answer(elsewhere, 'verification.scan', null);
  assert.deepEqual(
    (await callsOf(elsewhere, 'verification.scan')).map((params) => params.flowId),
    ['flow-q']
  );

  // --- A cancel that ended the verification here and did not reach the
  // other side.
  await show(
    verify,
    shown({
      flowId: 'flow-d',
      phase: 'compare',
      emojis: [{ symbol: '🐶', description: 'Dog' }],
    })
  );
  await verify.getByRole('button', { name: 'Cancel', exact: true }).click(PATIENCE);
  await waitingFor(verify, 'verification.cancel');
  await show(verify, shown({ flowId: 'flow-d', phase: 'cancelled', cancelledHere: true }));
  await answer(verify, 'verification.cancel', null, NETWORK);
  await verify.getByTestId('verification-cancelled').waitFor(PATIENCE);
  await verify.getByTestId('verification-failure').waitFor(PATIENCE);
  await verify.getByRole('button', { name: 'Try Again' }).click();
  await waitingFor(verify, 'verification.cancel');
  await answer(verify, 'verification.cancel', null);
  assert.deepEqual(
    (await callsOf(verify, 'verification.cancel')).map((params) => params.flowId),
    ['flow-d', 'flow-d']
  );

  // --- A verification that ended here by taking too long is shown: the
  // user saw it under way.
  await show(verify, shown({ flowId: 'flow-e', incoming: true, otherDeviceId: 'THIRDDEVICE' }));
  await verify.getByText('THIRDDEVICE').waitFor(PATIENCE);
  await show(
    verify,
    shown({
      flowId: 'flow-e',
      incoming: true,
      phase: 'cancelled',
      cancelledHere: true,
      cancelReason: 'It took too long.',
    })
  );
  await verify.getByText('It took too long.').waitFor(PATIENCE);
  await verify.getByTestId('verification-cancelled').waitFor(PATIENCE);

  // --- Try Again on a reset the homeserver never confirmed.
  const reset = await open('reset');
  await reset.evaluate(() =>
    window.cryptoDialogs.session({ resetProgress: 'unconfirmed', resetId: 7 })
  );
  await reset.getByRole('button', { name: 'Try Again' }).click(PATIENCE);
  await waitingFor(reset, 'crypto.cancelReset');
  // Another window canceled it, or started another one: nothing starts.
  await answer(reset, 'crypto.cancelReset', null, {
    code: 'not_found',
    message: 'this reset was canceled or replaced meanwhile, in another window',
  });
  await reset.getByText('replaced meanwhile, in another window').waitFor(PATIENCE);
  assert.equal(await reset.evaluate(() => window.cryptoDialogs.resetAsked), false);
  await reset.getByRole('button', { name: 'Try Again' }).click();
  await waitingFor(reset, 'crypto.cancelReset');
  await answer(reset, 'crypto.cancelReset', null);
  await reset.getByText('The reset dialog is open.').waitFor(PATIENCE);
  assert.deepEqual(await callsOf(reset, 'crypto.cancelReset'), [{ resetId: 7 }, { resetId: 7 }]);

  // --- The staged key of a reset: read again after a failure, and kept in
  // another window meanwhile.
  const finish = await open('finish');
  await waitingFor(finish, 'crypto.stagedRecoveryKey');
  await answer(finish, 'crypto.stagedRecoveryKey', null, NETWORK);
  await finish.getByRole('button', { name: 'Try Again' }).click(PATIENCE);
  await waitingFor(finish, 'crypto.stagedRecoveryKey');
  await answer(finish, 'crypto.stagedRecoveryKey', {
    key: { recoveryKey: 'EsTa bcde fghi jklm', change: 'staged-key' },
  });
  await finish.getByText('This key was shown before').waitFor(PATIENCE);
  await finish.getByRole('button', { name: 'Discard the New Key' }).click();
  await finish.getByRole('button', { name: 'Discard the New Key' }).click(PATIENCE);
  await waitingFor(finish, 'crypto.dropRecoveryKey');
  await answer(finish, 'crypto.dropRecoveryKey', null, {
    code: 'conflict',
    message:
      'This Recovery Key was saved in another window, and is the one in use now: keep the copy you saved.',
  });
  await finish.getByTestId('recovery-key-kept-elsewhere').waitFor(PATIENCE);
  assert.equal(await finish.getByTestId('recovery-key-replaced').count(), 0);

  // A read again that stalls can be closed while it waits, and the dialog
  // that goes when the answer comes is not taken as closed by the user.
  const stalled = await open('finish');
  await waitingFor(stalled, 'crypto.stagedRecoveryKey');
  await answer(stalled, 'crypto.stagedRecoveryKey', null, NETWORK);
  await stalled.getByRole('button', { name: 'Try Again' }).click(PATIENCE);
  await waitingFor(stalled, 'crypto.stagedRecoveryKey');
  await stalled.getByRole('button', { name: 'Close', exact: true }).click(PATIENCE);
  await stalled.getByText('The dialog is closed.').waitFor(PATIENCE);
  const replaced = await open('finish');
  await waitingFor(replaced, 'crypto.stagedRecoveryKey');
  await answer(replaced, 'crypto.stagedRecoveryKey', null, NETWORK);
  await replaced.getByRole('button', { name: 'Try Again' }).click(PATIENCE);
  await waitingFor(replaced, 'crypto.stagedRecoveryKey');
  await answer(replaced, 'crypto.stagedRecoveryKey', {
    key: { recoveryKey: 'EsTa bcde fghi jklm', change: 'staged-key' },
  });
  await replaced.getByText('This key was shown before').waitFor(PATIENCE);
  assert.equal(await replaced.getByText('The dialog is closed.').count(), 0);

  // --- A backup whose key cannot be read.
  const unreadable = await open('delete');
  await waitingFor(unreadable, 'crypto.backupDeletionPlan');
  await answer(unreadable, 'crypto.backupDeletionPlan', { kind: 'unreadable', version: '3' });
  await unreadable.getByTestId('backup-unreadable').waitFor(PATIENCE);
  assert.equal(await unreadable.getByRole('button', { name: 'Delete Backup' }).count(), 0);

  // --- A delete whose answer was lost, and a read after it that failed.
  const reread = await open('delete');
  await waitingFor(reread, 'crypto.backupDeletionPlan');
  await answer(reread, 'crypto.backupDeletionPlan', {
    kind: 'delete',
    version: '4',
    publicKey: 'backup-public-key',
  });
  await reread.getByRole('button', { name: 'Delete Backup' }).click(PATIENCE);
  await waitingFor(reread, 'crypto.deleteBackup');
  await answer(reread, 'crypto.deleteBackup', null, NETWORK);
  await waitingFor(reread, 'crypto.backupDeletionPlan');
  await answer(reread, 'crypto.backupDeletionPlan', null, NETWORK);
  await reread.getByText('Read failed, try again.').waitFor(PATIENCE);
  assert.equal(await reread.getByRole('button', { name: 'Delete Backup' }).count(), 0);
  assert.deepEqual(await callsOf(reread, 'crypto.deleteBackup'), [
    { version: '4', publicKey: 'backup-public-key' },
  ]);

  // --- The Devices page without, then with, the identity provider's pages.
  const devices = await open('devices');
  const others = devices.getByTestId('other-devices');
  await others.getByText('Device PHONE', { exact: true }).waitFor(PATIENCE);
  await devices.waitForFunction(
    () => window.mockBackend.calls().some((call) => call.method === 'devices.accountManagement'),
    null,
    PATIENCE
  );
  assert.equal(await devices.getByTestId('device-dashboard').count(), 0);
  assert.equal(await devices.getByTestId('remove-at-provider').count(), 0);
  // Signing out happens here: the device is picked.
  const phone = devices.locator('[data-device-id="PHONE"]');
  await phone.getByText('Sign Out', { exact: true }).click(PATIENCE);
  const signOutBar = devices.getByTestId('sign-out-bar');
  await signOutBar.waitFor(PATIENCE);
  const initialLookups = (await callsOf(devices, 'devices.accountManagement')).length;
  await devices.evaluate(() => {
    window.cryptoDialogs.holdManagement(true);
    window.cryptoDialogs.device('TABLET', { lastSeenTs: 1_800_000_000_000 });
  });
  await others.locator('[data-device-id]').first().getByText('Device TABLET').waitFor(PATIENCE);
  assert.equal((await callsOf(devices, 'devices.accountManagement')).length, initialLookups);
  assert.ok(await phone.getByText('Keep', { exact: true }).isVisible());
  await devices.evaluate(() => window.cryptoDialogs.device('DESKTOP', {}));
  await waitingFor(devices, 'devices.accountManagement');
  await signOutBar.waitFor(PATIENCE);
  assert.ok(await phone.getByText('Keep', { exact: true }).isVisible());
  assert.ok(await signOutBar.getByRole('button', { name: 'Sign Out' }).isDisabled());
  // Returning to the original set still requires its new provider lookup.
  await devices.evaluate(() => window.cryptoDialogs.removeDevice('DESKTOP'));
  await waitingFor(devices, 'devices.accountManagement', 2);
  assert.ok(await signOutBar.getByRole('button', { name: 'Sign Out' }).isDisabled());
  await answer(devices, 'devices.accountManagement', { remove: {}, unreachable: false });
  assert.ok(await signOutBar.getByRole('button', { name: 'Sign Out' }).isDisabled());
  await answer(devices, 'devices.accountManagement', { remove: {}, unreachable: false });
  await devices.evaluate(() => window.cryptoDialogs.holdManagement(false));

  // An open password confirmation belongs to the exact confirmed selection.
  const tablet = devices.locator('[data-device-id="TABLET"]');
  await tablet.getByText('Sign Out', { exact: true }).click(PATIENCE);
  await signOutBar.getByRole('button', { name: 'Sign Out' }).click(PATIENCE);
  const confirmSignOut = devices.getByTestId('devices-password');
  await confirmSignOut.waitFor(PATIENCE);
  await devices.evaluate(() => window.cryptoDialogs.removeDevice('TABLET'));
  await confirmSignOut.waitFor({ state: 'detached', ...PATIENCE });
  await devices.getByText('device not found', { exact: true }).waitFor(PATIENCE);
  assert.ok(await signOutBar.isVisible(), 'the other selected device stays selected');
  await answer(devices, 'devices.delete', null);
  await devices.evaluate(() => window.cryptoDialogs.device('TABLET', {}));
  await phone.getByText('Keep', { exact: true }).click(PATIENCE);
  await signOutBar.waitFor({ state: 'detached', ...PATIENCE });

  // This device verified the other one, and lost its own verification
  // before the end: the end says the other device is verified only once its
  // row says so now, for the keys the verification compared.
  const verifier = await open('verification');
  const otherFlow = shown({
    flowId: 'verifies-other',
    incoming: false,
    otherDeviceKey: 'OTHERKEY',
  });
  await show(verifier, otherFlow);
  await verifier.getByText('Waiting for your other device', { exact: false }).waitFor(PATIENCE);
  await verifier.evaluate(() => {
    window.cryptoDialogs.session({ verified: false });
    window.cryptoDialogs.device('OTHERDEVICE', { verified: false, ed25519Key: 'OTHERKEY' });
  });
  await show(verifier, { ...otherFlow, phase: 'done' });
  await verifier.getByRole('button', { name: 'Done' }).waitFor(PATIENCE);
  const claim = verifier.getByText(/It can now receive the keys to your encrypted messages/);
  await verifier.getByText('is verified…', { exact: false }).waitFor(PATIENCE);
  assert.equal(await claim.count(), 0, 'no claim without the other device’s current proof');
  await verifier.evaluate(() =>
    window.cryptoDialogs.device('OTHERDEVICE', { verified: undefined, verificationError: true })
  );
  await verifier.getByText('Could not check whether', { exact: false }).waitFor(PATIENCE);
  assert.equal(await claim.count(), 0);
  // Another device took the ID since, with other keys, and is verified: its
  // badge is not the compared device's.
  await verifier.evaluate(() =>
    window.cryptoDialogs.device('OTHERDEVICE', {
      verified: true,
      verificationError: false,
      ed25519Key: 'NEWKEY',
    })
  );
  await verifier.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  );
  assert.equal(await claim.count(), 0, 'no claim for a device that took the ID');
  await verifier.getByText('Could not check whether', { exact: false }).waitFor(PATIENCE);
  await verifier.evaluate(() =>
    window.cryptoDialogs.device('OTHERDEVICE', { ed25519Key: 'OTHERKEY' })
  );
  await claim.waitFor(PATIENCE);
  // The list read again keeps the claim until it answers, in every frame.
  await verifier.evaluate(() => window.cryptoDialogs.gap('devices'));
  for (let frame = 0; frame < 10; frame += 1) {
    assert.ok(await claim.isVisible(), 'the claim stays while the list is read again');
    // eslint-disable-next-line no-await-in-loop
    await verifier.waitForTimeout(50);
  }
  await verifier.evaluate(() => window.cryptoDialogs.resume('devices'));
  await verifier.evaluate(() => window.cryptoDialogs.devicesStatus('checking'));
  await verifier.waitForTimeout(300);
  assert.ok(await claim.isVisible(), 'the claim stays while trust is checked again');
  // An answer that is worse replaces it at once.
  await verifier.evaluate(() => {
    window.cryptoDialogs.device('OTHERDEVICE', { verified: false });
    window.cryptoDialogs.devicesStatus('ready');
  });
  await claim.waitFor({ state: 'detached', ...PATIENCE });
  await verifier.getByText('is verified…', { exact: false }).waitFor(PATIENCE);

  // A row that stays unverified under the compared keys, or a device that
  // has no keys at all, does not leave the end checking for ever.
  const settling = await open('verification', { clock: true });
  await show(settling, otherFlow);
  await settling.getByText('Waiting for your other device', { exact: false }).waitFor(PATIENCE);
  await settling.evaluate(() =>
    window.cryptoDialogs.device('OTHERDEVICE', { verified: false, ed25519Key: 'OTHERKEY' })
  );
  await show(settling, { ...otherFlow, phase: 'done' });
  await settling.getByText('is verified…', { exact: false }).waitFor(PATIENCE);
  await settling.clock.runFor(29_000);
  assert.equal(
    await settling.getByText('Could not check whether', { exact: false }).count(),
    0,
    'still checking before the settling time'
  );
  await settling.clock.runFor(2_000);
  await settling.getByText('Could not check whether', { exact: false }).waitFor(PATIENCE);
  await settling.evaluate(() =>
    window.cryptoDialogs.device('OTHERDEVICE', { verified: true, ed25519Key: 'OTHERKEY' })
  );
  await settling
    .getByText(/It can now receive the keys to your encrypted messages/)
    .waitFor(PATIENCE);
  const keyless = await open('verification');
  await show(keyless, { ...otherFlow, flowId: 'verifies-keyless' });
  await keyless.getByText('Waiting for your other device', { exact: false }).waitFor(PATIENCE);
  await keyless.evaluate(() =>
    window.cryptoDialogs.device('OTHERDEVICE', {
      hasKeys: false,
      verified: false,
      ed25519Key: undefined,
    })
  );
  await show(keyless, { ...otherFlow, flowId: 'verifies-keyless', phase: 'done' });
  await keyless.getByText('Could not check whether', { exact: false }).waitFor(PATIENCE);

  const provider = 'https://auth.example.org/account/';
  await devices
    .context()
    .route(`${provider}**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>The identity provider</p>' })
    );
  await devices.evaluate(
    (account) =>
      window.cryptoDialogs.management({
        unreachable: false,
        devices: `${account}?action=org.matrix.devices_list`,
        remove: {
          PHONE: `${account}?action=org.matrix.device_delete&device_id=PHONE`,
          TABLET: `${account}?action=org.matrix.device_delete&device_id=TABLET`,
        },
      }),
    provider
  );
  await devices.evaluate(() => window.cryptoDialogs.replaceSession());
  const dashboard = devices.getByTestId('device-dashboard');
  await dashboard.getByText('Device Dashboard', { exact: true }).waitFor(PATIENCE);
  assert.deepEqual(
    (await callsOf(devices, 'devices.accountManagement')).at(-1),
    { deviceIds: ['PHONE', 'TABLET'] },
    'the removal page of each other device is asked for before it is clicked'
  );
  const opened = async (click) => {
    const [page] = await Promise.all([devices.context().waitForEvent('page', PATIENCE), click()]);
    await page.waitForURL(/auth\.example\.org/, PATIENCE);
    const url = page.url();
    await page.close();
    return url;
  };
  assert.equal(
    await opened(() => dashboard.getByRole('button', { name: 'Open' }).click(PATIENCE)),
    `${provider}?action=org.matrix.devices_list`
  );
  // Signing out a device opens its removal at the provider, and picks nothing.
  assert.equal(
    await opened(() => phone.getByTestId('remove-at-provider').click(PATIENCE)),
    `${provider}?action=org.matrix.device_delete&device_id=PHONE`
  );
  assert.equal(await devices.getByTestId('sign-out-bar').count(), 0);
  assert.equal(await devices.getByText('Keep', { exact: true }).count(), 0);
  // Signed out elsewhere since the page asked: Sign Out asks the homeserver
  // again at the click and opens nothing for a device it no longer lists.
  const asked = (await callsOf(devices, 'devices.accountManagement')).length;
  const management = (remove) =>
    devices.evaluate(
      ([account, ids]) =>
        window.cryptoDialogs.management({
          unreachable: false,
          devices: `${account}?action=org.matrix.devices_list`,
          remove: Object.fromEntries(
            ids.map((id) => [id, `${account}?action=org.matrix.device_delete&device_id=${id}`])
          ),
        }),
      [provider, remove]
    );
  await management(['TABLET']);
  // In a browser a window opens at the click, while the click allows one,
  // and closes again when there is no page to show.
  const popups = [];
  const popup = (page) => {
    popups.push(page);
  };
  devices.context().on('page', popup);
  await phone.getByTestId('remove-at-provider').click(PATIENCE);
  await devices
    .getByTestId('device-security')
    .getByText('device not found', { exact: false })
    .waitFor(PATIENCE);
  devices.context().off('page', popup);
  await Promise.all(
    popups.map((page) => (page.isClosed() ? undefined : page.waitForEvent('close', PATIENCE)))
  );
  assert.ok(
    popups.every((page) => !page.url().includes('auth.example.org')),
    'no page opens for a device no longer listed'
  );
  assert.deepEqual((await callsOf(devices, 'devices.accountManagement')).slice(asked), [
    { deviceIds: ['PHONE'] },
  ]);
  await management(['PHONE', 'TABLET']);
  assert.equal(
    await opened(() => phone.getByTestId('remove-at-provider').click(PATIENCE)),
    `${provider}?action=org.matrix.device_delete&device_id=PHONE`
  );
  // A slow answer: the window opened at the click, before the answer, and
  // goes to the removal page once the answer comes.
  await devices.evaluate(() => window.cryptoDialogs.holdManagement(true));
  const [slow] = await Promise.all([
    devices.context().waitForEvent('page', PATIENCE),
    phone.getByTestId('remove-at-provider').click(PATIENCE),
  ]);
  await waitingFor(devices, 'devices.accountManagement');
  assert.ok(!slow.url().includes('auth.example.org'), 'opened before the answer');
  await answer(devices, 'devices.accountManagement', {
    unreachable: false,
    devices: `${provider}?action=org.matrix.devices_list`,
    remove: { PHONE: `${provider}?action=org.matrix.device_delete&device_id=PHONE` },
  });
  await slow.waitForURL(/auth\.example\.org/, PATIENCE);
  assert.equal(slow.url(), `${provider}?action=org.matrix.device_delete&device_id=PHONE`);
  await slow.close();
  await devices.evaluate(() => window.cryptoDialogs.holdManagement(false));
  await devices
    .getByTestId('device-security')
    .getByText('device not found', { exact: false })
    .waitFor({ state: 'detached', ...PATIENCE });

  // A list failure keeps descriptions and the dashboard but suspends actions.
  await tablet.getByRole('button', { name: 'Rename' }).click(PATIENCE);
  const rename = tablet.getByRole('button', { name: 'Save' });
  assert.ok(await rename.isEnabled());
  await devices.evaluate(() => window.cryptoDialogs.devicesStatus('error'));
  await devices
    .getByTestId('device-security')
    .getByText('Unexpected Error!', { exact: true })
    .waitFor(PATIENCE);
  assert.ok(await dashboard.isVisible());
  assert.ok(await phone.getByTestId('remove-at-provider').isDisabled());
  assert.ok(await phone.getByRole('button', { name: 'Rename' }).isDisabled());
  assert.ok(await rename.isDisabled(), 'the already open rename cannot submit');
  // The badge stays as last read, marked, beside the error.
  assert.ok(await phone.getByText('Verified', { exact: true }).isVisible());
  assert.ok(await phone.getByTestId('trust-rechecking').isVisible());
  await devices.getByTestId('device-security').getByRole('button', { name: 'Try Again' }).click();
  await phone.locator('[data-testid="remove-at-provider"]:enabled').waitFor(PATIENCE);
  assert.ok(await rename.isEnabled());
  await tablet.getByRole('button', { name: 'Cancel' }).click(PATIENCE);

  // The dashboard and existing links stay visible during a refresh and error.
  await devices.evaluate(() => {
    window.cryptoDialogs.holdManagement(true);
    window.cryptoDialogs.device('DESKTOP', {});
  });
  await waitingFor(devices, 'devices.accountManagement');
  assert.ok(await dashboard.isVisible());
  assert.ok(await phone.getByTestId('remove-at-provider').isDisabled());
  await answer(devices, 'devices.accountManagement', { remove: {}, unreachable: true });
  await devices.getByTestId('provider-unreachable').waitFor(PATIENCE);
  assert.ok(await dashboard.isVisible());
  assert.ok(await phone.getByTestId('remove-at-provider').isDisabled());
  await devices.evaluate(() => {
    window.cryptoDialogs.holdManagement(false);
    window.cryptoDialogs.removeDevice('DESKTOP');
  });
  await devices.getByTestId('provider-unreachable').waitFor({ state: 'detached', ...PATIENCE });

  // Opened again while the homeserver has not answered yet: nothing can be
  // signed out, here or there.
  await devices.evaluate(() => window.cryptoDialogs.holdManagement(true));
  await devices.evaluate(() => window.cryptoDialogs.replaceSession());
  await waitingFor(devices, 'devices.accountManagement');
  const held = phone.getByTestId('sign-out-device');
  await held.waitFor(PATIENCE);
  assert.ok(await held.isDisabled(), 'Sign Out waits for the answer');
  assert.equal(await devices.getByTestId('remove-at-provider').count(), 0);
  assert.equal(await devices.getByTestId('device-dashboard').count(), 0);
  await held.click({ force: true });
  assert.equal(await devices.getByTestId('sign-out-bar').count(), 0);
  // The homeserver could not be asked, and it named a provider before: the
  // page says so and signs nothing out here.
  await answer(devices, 'devices.accountManagement', { remove: {}, unreachable: true });
  await devices.getByTestId('provider-unreachable').waitFor(PATIENCE);
  assert.ok(await held.isDisabled(), 'Sign Out stays held');
  // Try Again finds the provider.
  await devices.evaluate(() => window.cryptoDialogs.holdManagement(false));
  await devices
    .getByTestId('provider-unreachable')
    .getByRole('button', { name: 'Try Again' })
    .click();
  await phone.getByTestId('remove-at-provider').waitFor(PATIENCE);
  assert.equal(await devices.getByTestId('provider-unreachable').count(), 0);

  // An unsuccessful lookup cannot assert a previous proof as current.
  const deviceSecurity = devices.getByTestId('device-security');
  await devices.evaluate(() => {
    window.cryptoDialogs.session({ verificationError: true });
    window.cryptoDialogs.device('PHONE', { verificationError: true });
    window.cryptoDialogs.device('TABLET', {
      hasKeys: undefined,
      verified: undefined,
      verificationError: true,
    });
  });
  await devices.getByText('Could not load device keys.').waitFor(PATIENCE);
  await deviceSecurity.getByText('Could not check this device’s verification.').waitFor(PATIENCE);
  assert.equal(await deviceSecurity.getByText('Verified', { exact: true }).count(), 0);
  assert.equal(await phone.getByText('Verified', { exact: true }).count(), 0);
  assert.equal(await tablet.getByText(/Unverified|No Encryption/).count(), 0);
  await devices.evaluate(() => {
    window.cryptoDialogs.session({ verified: undefined, verificationError: false });
    window.cryptoDialogs.device('PHONE', { verified: undefined, verificationError: false });
    window.cryptoDialogs.device('TABLET', { verificationError: false });
  });
  await deviceSecurity.getByText('Checking this device’s verification.').waitFor(PATIENCE);
  await deviceSecurity.getByText('Unknown', { exact: true }).waitFor(PATIENCE);
  await devices.evaluate(() =>
    window.cryptoDialogs.session({ verified: false, verificationError: false })
  );
  await deviceSecurity.getByText('Unverified', { exact: true }).waitFor(PATIENCE);

  const interrupted = await open('devices');
  const interruptedSecurity = interrupted.getByTestId('device-security');
  const currentRow = interrupted.locator('[data-device-id="MOCKDEVICE"]');
  const otherRow = interrupted.locator('[data-device-id="PHONE"]');
  const currentBadge = currentRow.getByText('Verified', { exact: true });
  await currentBadge.waitFor(PATIENCE);
  await interrupted.evaluate(() => window.cryptoDialogs.device('PHONE', { verified: false }));
  const verifyOther = otherRow.getByTestId('verify-device');
  await verifyOther.waitFor(PATIENCE);
  // Signed in again under the same ID with other keys: unverified, with
  // Verify and Sign Out, and a line that says the keys changed.
  const keysChanged = otherRow.getByTestId('device-keys-changed');
  assert.equal(await keysChanged.count(), 0);
  await interrupted.evaluate(() =>
    window.cryptoDialogs.device('PHONE', { verified: false, keysChanged: true })
  );
  await keysChanged
    .getByText('keys changed since Dirac last saw it', { exact: false })
    .waitFor(PATIENCE);
  assert.ok(await otherRow.getByText('Unverified', { exact: true }).isVisible());
  assert.ok(await verifyOther.isVisible());
  assert.ok(await otherRow.getByTestId('sign-out-device').isVisible());
  await interrupted.evaluate(() => window.cryptoDialogs.device('PHONE', { keysChanged: false }));
  await keysChanged.waitFor({ state: 'detached', ...PATIENCE });
  // A recheck shows trust as last read, with a mark beside it, and holds
  // every action that rests on it until the answer: no frame shows it blank.
  const securityBadge = interruptedSecurity.getByTestId('device-verification-badge');
  const otherBadge = otherRow.getByText('Unverified', { exact: true });
  const rechecking = (row) => row.getByTestId('trust-rechecking');
  const neverBlank = async (what) => {
    for (let frame = 0; frame < 10; frame += 1) {
      assert.ok(await currentBadge.isVisible(), `${what}: this device's row lost its badge`);
      assert.ok(await otherBadge.isVisible(), `${what}: the other device lost its badge`);
      assert.equal(await securityBadge.innerText(), 'Verified', `${what}: the badge changed`);
      // eslint-disable-next-line no-await-in-loop
      await interrupted.waitForTimeout(50);
    }
  };
  await interrupted.evaluate(() => window.cryptoDialogs.gap('devices'));
  await rechecking(currentRow).waitFor(PATIENCE);
  await neverBlank('devices rechecked');
  assert.ok(await currentRow.getByText('This laptop').isVisible());
  assert.ok(await otherRow.getByText('Device PHONE').isVisible());
  assert.ok(await otherRow.getByRole('button', { name: 'Rename' }).isDisabled());
  assert.ok(await verifyOther.isDisabled(), 'Verify waits for the list read again');
  await interrupted.evaluate(() => window.cryptoDialogs.resume('devices'));
  await rechecking(currentRow).waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(await verifyOther.isEnabled());
  await interrupted.evaluate(() => window.cryptoDialogs.gap('session'));
  await rechecking(interruptedSecurity).waitFor(PATIENCE);
  await neverBlank('session rechecked');
  assert.equal(
    await interruptedSecurity.getByText('Checking this device’s verification.').count(),
    0
  );
  assert.ok(await verifyOther.isDisabled(), 'Verify waits for this device read again');
  await interrupted.evaluate(() => window.cryptoDialogs.resume('session'));
  await rechecking(interruptedSecurity).waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(await verifyOther.isEnabled());
  // The backend reads this device's verification again (a new subscription
  // after a reconnect): the last read stays, marked, and Verify waits.
  await interrupted.evaluate(() => window.cryptoDialogs.session({ verificationChecking: true }));
  await rechecking(interruptedSecurity).waitFor(PATIENCE);
  await neverBlank('verification read again');
  assert.ok(await verifyOther.isDisabled());
  await interrupted.evaluate(() => window.cryptoDialogs.session({ verificationChecking: false }));
  await rechecking(interruptedSecurity).waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(await verifyOther.isEnabled());
  // A new backend (a newer build's worker, a restarted server) has read
  // nothing yet: its first answers carry no trust, and what was shown stays.
  await interrupted.evaluate(() => {
    window.cryptoDialogs.gap('session');
    window.cryptoDialogs.gap('devices');
  });
  await interrupted.evaluate(() => {
    window.cryptoDialogs.devicesStatus('checking');
    window.cryptoDialogs.device('PHONE', { verified: undefined, hasKeys: undefined });
    window.cryptoDialogs.session({ verified: undefined, verificationChecking: true });
    window.cryptoDialogs.resume('session');
    window.cryptoDialogs.resume('devices');
  });
  await rechecking(interruptedSecurity).waitFor(PATIENCE);
  await neverBlank('a new backend reading trust again');
  assert.ok(await verifyOther.isDisabled(), 'Verify waits for the new backend');
  await interrupted.evaluate(() => {
    window.cryptoDialogs.session({ verified: true, verificationChecking: false });
    window.cryptoDialogs.device('PHONE', { verified: false, hasKeys: true });
    window.cryptoDialogs.devicesStatus('ready');
  });
  await rechecking(interruptedSecurity).waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(await verifyOther.isEnabled());

  // An open password confirmation outlives a recheck of the list with what
  // was typed, and its answer waits for the list read again.
  await otherRow.getByText('Sign Out', { exact: true }).click(PATIENCE);
  const interruptedBar = interrupted.getByTestId('sign-out-bar');
  await interruptedBar.getByRole('button', { name: 'Sign Out' }).click(PATIENCE);
  const password = interrupted.getByTestId('devices-password');
  await password.waitFor(PATIENCE);
  const passwordInput = password.locator('input[name="passwordInput"]');
  await passwordInput.fill('a throwaway password');
  await interrupted.evaluate(() => window.cryptoDialogs.devicesStatus('checking'));
  await rechecking(otherRow).waitFor(PATIENCE);
  assert.ok(await password.isVisible(), 'the confirmation stays open through a recheck');
  assert.equal(await passwordInput.inputValue(), 'a throwaway password');
  await password.getByRole('button', { name: 'Sign Out' }).click(PATIENCE);
  await password.getByTestId('sign-out-waiting').waitFor(PATIENCE);
  await interrupted.waitForTimeout(300);
  assert.deepEqual(await interrupted.evaluate(() => window.mockBackend.replies()), []);
  await interrupted.evaluate(() => window.cryptoDialogs.devicesStatus('ready'));
  await interrupted.waitForFunction(
    () => window.mockBackend.replies().length === 1,
    null,
    PATIENCE
  );
  assert.equal(
    (await interrupted.evaluate(() => window.mockBackend.replies()))[0]?.stage,
    'm.login.password'
  );
  await answer(interrupted, 'devices.delete', null);
  await interruptedBar.waitFor({ state: 'detached', ...PATIENCE });

  // An answer worse than the one shown replaces it at once.
  await interrupted.evaluate(() => {
    window.cryptoDialogs.device('MOCKDEVICE', { hasKeys: undefined, verified: undefined });
    window.cryptoDialogs.session({ verified: false });
    window.cryptoDialogs.devicesStatus('checking');
  });
  await currentRow.getByText('Unverified', { exact: true }).waitFor(PATIENCE);
  assert.equal(await securityBadge.innerText(), 'Unverified');

  const rail = await open('rail');
  await rail.evaluate(() => window.cryptoDialogs.session({ verified: undefined }));
  await rail
    .getByRole('button', { name: 'Checking this device’s verification.' })
    .waitFor(RAIL_PATIENCE);
  await rail.evaluate(() => window.cryptoDialogs.session({ verificationError: true }));
  await rail
    .getByRole('button', { name: 'Could not check this device’s verification.' })
    .waitFor(PATIENCE);
  await rail.evaluate(() => {
    window.cryptoDialogs.session({ verified: true, verificationError: false });
    window.cryptoDialogs.device('PHONE', { verified: undefined });
    window.cryptoDialogs.device('TABLET', { verified: false });
  });
  const otherReminder = rail.getByTestId('unverified-devices-tab');
  const oneUnverifiedDevice = otherReminder.and(rail.locator('[data-count="1"]'));
  await oneUnverifiedDevice.waitFor(PATIENCE);
  await rail.evaluate(() => window.cryptoDialogs.device('PHONE', { verificationError: true }));
  await oneUnverifiedDevice
    .and(rail.getByRole('button', { name: 'Could not load device keys.' }))
    .waitFor(RAIL_PATIENCE);

  // What stays unknown stops claiming the rail after its bounded recheck,
  // and Settings > Devices keeps showing it; an unverified device still
  // claims it, and a device that becomes unknown later does again. The
  // page's clock, installed before it loads, is advanced until each state
  // shows.
  const bounded = await open('rail', { clock: true });
  const shield = (attributes) =>
    bounded.locator(`[data-testid="unverified-devices-tab"]${attributes}`);
  const advanceUntil = async (what, done, step) => {
    for (let elapsed = 0; elapsed <= 300_000; elapsed += step) {
      // eslint-disable-next-line no-await-in-loop
      if (await done()) return elapsed;
      // eslint-disable-next-line no-await-in-loop
      await bounded.clock.runFor(step);
    }
    throw new Error(`${what}: not within 300 s of the page's clock`);
  };
  /** Advances the clock by `ms`, checking at every second that `check` holds. */
  const holdFor = async (what, ms, check) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
      // eslint-disable-next-line no-await-in-loop
      assert.ok(await check(), `${what}, after ${elapsed} ms`);
      // eslint-disable-next-line no-await-in-loop
      await bounded.clock.runFor(1_000);
    }
  };
  const status = (value) => () =>
    bounded.evaluate((v) => window.cryptoDialogs.devicesStatus(v), value);
  const noStatus = async () => (await shield('[data-status]').count()) === 0;
  await bounded.evaluate(() => {
    window.cryptoDialogs.device('PHONE', { verified: undefined, verificationError: true });
    window.cryptoDialogs.device('TABLET', { verified: false });
  });
  await advanceUntil(
    'the unknown device shown',
    async () => (await shield('[data-status="error"][data-count="1"]').count()) === 1,
    1_000
  );
  // A refresh passes through a list that is not ready: the count stays, and
  // the period goes on.
  await status('checking')();
  await holdFor(
    'the count kept while the list refreshes',
    5_000,
    async () => (await shield('[data-count="1"]').count()) === 1
  );
  await status('ready')();
  const givenUp = await advanceUntil('the unknown device given up', noStatus, 1_000);
  assert.ok(
    givenUp >= 100_000 && givenUp < 112_000,
    `given up ${givenUp} ms after it was shown, a refresh included`
  );
  assert.equal(await shield('[data-count="1"]').count(), 1, 'the unverified device still counts');
  // The same failure, alternating between a failed and a loading list, does
  // not come back.
  const alternating = ['error', 'checking', 'error', 'ready'];
  for (let i = 0; i < alternating.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await status(alternating[i])();
    // eslint-disable-next-line no-await-in-loop
    await holdFor(`nothing shown again (${alternating[i]})`, 15_000, noStatus);
  }
  await bounded.evaluate(() => window.cryptoDialogs.device('TABLET', { verified: true }));
  await advanceUntil('the shield gone', async () => (await shield('').count()) === 0, 1_000);
  await bounded.evaluate(() => window.cryptoDialogs.device('TABLET', { verified: undefined }));
  await advanceUntil(
    'a device unknown later shown',
    async () => (await shield('[data-status="error"]').count()) === 1,
    1_000
  );
  // A list read again after one that left nothing unresolved keeps showing
  // that: nothing claims the rail while the list, or its stream, starts over.
  const nothing = async () => (await shield('').count()) === 0;
  await bounded.evaluate(() => {
    window.cryptoDialogs.device('PHONE', { verified: true, verificationError: false });
    window.cryptoDialogs.device('TABLET', { verified: true });
  });
  await advanceUntil('nothing to show', nothing, 1_000);
  await status('checking')();
  await holdFor('nothing shown while the list is read again', 15_000, nothing);
  await bounded.evaluate(() => window.cryptoDialogs.gap('devices'));
  await holdFor('nothing shown while the stream starts over', 15_000, nothing);
  await bounded.evaluate(() => window.cryptoDialogs.resume('devices'));
  await status('ready')();

  const signIn = await open('sign-in');
  const damage = signIn.getByTestId('identity-damaged');
  await damage.waitFor(PATIENCE);
  await signIn.evaluate(() =>
    window.cryptoDialogs.session({ verified: undefined, identityDamaged: false })
  );
  await damage.waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(await signIn.evaluate(() => window.cryptoDialogs.signInPending()));
  await signIn.evaluate(() => window.cryptoDialogs.session({ verified: false }));
  await signIn.getByTestId('verify-later').click(PATIENCE);
  assert.equal(await signIn.evaluate(() => window.cryptoDialogs.signInPending()), false);

  const pendingRole = await open('verification');
  await pendingRole.evaluate(() =>
    window.cryptoDialogs.session({ verified: undefined, verificationError: true })
  );
  await show(pendingRole, shown({ flowId: 'checking-role', incoming: true }));
  await pendingRole.getByText('Could not check this device’s verification.').waitFor(PATIENCE);
  assert.ok(await pendingRole.getByRole('button', { name: 'Accept', exact: true }).isDisabled());
  await pendingRole.evaluate(() =>
    window.cryptoDialogs.session({ verified: true, verificationError: false })
  );
  await pendingRole.getByText('asks to be verified.', { exact: false }).waitFor(PATIENCE);
  assert.ok(await pendingRole.getByRole('button', { name: 'Accept', exact: true }).isEnabled());

  const completedBeforeRole = await open('verification');
  await completedBeforeRole.evaluate(() => window.cryptoDialogs.session({ verified: undefined }));
  const beforeRole = shown({ flowId: 'done-before-role', incoming: true });
  await show(completedBeforeRole, beforeRole);
  const checking = completedBeforeRole.getByText('Checking this device’s verification.');
  await checking.waitFor(PATIENCE);
  await show(completedBeforeRole, { ...beforeRole, phase: 'done' });
  await completedBeforeRole.getByRole('button', { name: 'Done' }).waitFor(PATIENCE);
  await checking.waitFor(PATIENCE);
  await completedBeforeRole.evaluate(() => window.cryptoDialogs.session({ verified: true }));
  await completedBeforeRole
    .getByText('This device is verified.', { exact: true })
    .waitFor(PATIENCE);
  assert.equal(
    await completedBeforeRole
      .getByText(/It can now receive the keys to your encrypted messages/)
      .count(),
    0
  );

  const identityReplaced = 'Your identity was reset on another device. Verify this device again.';
  const completed = await open('verification');
  const self = shown({ flowId: 'identity-replacement', phase: 'requested', incoming: false });
  await completed.evaluate(() => {
    window.cryptoDialogs.session({ verified: false, recovery: 'incomplete' });
  });
  await show(completed, self);
  await completed.getByText('Waiting for your other device', { exact: false }).waitFor(PATIENCE);
  await show(completed, { ...self, phase: 'done' });
  await completed.getByText('Waiting for this device to be verified…').waitFor(PATIENCE);
  await completed.evaluate(() => window.cryptoDialogs.session({ verified: true }));
  const success = completed.getByText('This device is verified.', { exact: true });
  await success.waitFor(PATIENCE);
  await completed.evaluate(() => {
    window.cryptoDialogs.session({ verified: false, identityReplaced: true });
  });
  await completed.getByText(identityReplaced).waitFor(PATIENCE);
  assert.equal(await success.count(), 0);

  const keys = await open('message-keys');
  const keysDialog = keys.getByTestId('message-keys-dialog');
  await keysDialog.getByText('This device is verified.').waitFor(PATIENCE);
  // A lost message on the session's stream keeps the status in every frame.
  await keys.evaluate(() => window.cryptoDialogs.gap('session'));
  for (let frame = 0; frame < 10; frame += 1) {
    assert.ok(
      // eslint-disable-next-line no-await-in-loop
      await keysDialog.getByText('This device is verified.').isVisible(),
      'the Message Keys status stays while the session is read again'
    );
    // eslint-disable-next-line no-await-in-loop
    await keys.waitForTimeout(50);
  }
  await keys.evaluate(() => window.cryptoDialogs.resume('session'));
  await keys.evaluate(() => {
    window.cryptoDialogs.session({
      verified: false,
      recovery: 'incomplete',
      identityReplaced: true,
    });
  });
  await keysDialog.getByText(identityReplaced).waitFor(PATIENCE);
  assert.equal(await keysDialog.getByText('This device is verified.').count(), 0);

  const keysRail = await open('message-keys-rail');
  const restoreFailure = { total: 10, failed: 2 };
  const failedBadge = '[data-testid="recovery-tab"][data-keys="failed"]';
  await keysRail.evaluate(
    (restorePartial) => window.cryptoDialogs.backup({ restoreFailed: true, restorePartial }),
    restoreFailure
  );
  await keysRail.locator(failedBadge).waitFor(PATIENCE);
  // The shield keeps its Message Keys state while the session is read again.
  await keysRail.evaluate(() => window.cryptoDialogs.gap('session'));
  for (let frame = 0; frame < 10; frame += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await keysRail.locator(failedBadge).count(), 1, 'the shield kept its state');
    // eslint-disable-next-line no-await-in-loop
    await keysRail.waitForTimeout(50);
  }
  await keysRail.evaluate(() => window.cryptoDialogs.resume('session'));
  await keysRail.locator(failedBadge).click(PATIENCE);
  const warning = keysRail.getByTestId('message-keys-dialog');
  await warning
    .getByText('This device is verified. 2 of 10 message keys could not be loaded.')
    .waitFor(PATIENCE);
  await warning.getByRole('button', { name: 'Done' }).click();
  await keysRail.locator(failedBadge).waitFor({ state: 'detached', ...PATIENCE });
  await keysRail.evaluate(() => {
    window.cryptoDialogs.backup({
      restorePartial: undefined,
      restoreError: 'The homeserver did not answer.',
    });
  });
  await keysRail.locator(failedBadge).waitFor(PATIENCE);
  // A restore that did not get through is tried again from the warning;
  // keys that could not be read are not.
  await keysRail.locator(failedBadge).click(PATIENCE);
  await warning
    .getByText('This device is verified. The homeserver did not answer.')
    .waitFor(PATIENCE);
  await warning.getByRole('button', { name: 'Try Again' }).click(PATIENCE);
  await waitingFor(keysRail, 'crypto.restoreBackup');
  assert.equal(
    await warning.getByRole('button', { name: 'Try Again' }).isDisabled(),
    true,
    'Try Again is offered again while the restore runs'
  );
  await keysRail.evaluate(() => {
    window.cryptoDialogs.backup({
      restoreFailed: false,
      restoreError: undefined,
      restore: { done: 1, total: 4 },
    });
  });
  await warning.getByText('Message keys are still loading.', { exact: false }).waitFor(PATIENCE);
  await keysRail.evaluate(() => {
    window.cryptoDialogs.backup({ restore: undefined, restoreFailed: true, restoreError: 'Cut.' });
  });
  await answer(keysRail, 'crypto.restoreBackup', null, { code: 'internal', message: 'Cut.' });
  await warning.getByText('This device is verified. Cut.').waitFor(PATIENCE);
  await warning.getByRole('button', { name: 'Try Again' }).click(PATIENCE);
  await waitingFor(keysRail, 'crypto.restoreBackup');
  await keysRail.evaluate(() => {
    window.cryptoDialogs.backup({ restoreFailed: false, restoreError: undefined });
  });
  await answer(keysRail, 'crypto.restoreBackup', { version: '1', total: 4, imported: 4 });
  await keysRail.locator(failedBadge).waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await callsOf(keysRail, 'crypto.restoreBackup').then((c) => c.length), 2);
  await warning.getByText('This device is verified.', { exact: true }).waitFor(PATIENCE);
  await warning.getByRole('button', { name: 'Done' }).click(PATIENCE);
  await warning.waitFor({ state: 'detached', ...PATIENCE });
  // Keys that could not be read, without a restore that failed on its way.
  await keysRail.evaluate(() =>
    window.cryptoDialogs.backup({
      restoreFailed: true,
      restoreError: undefined,
      restorePartial: { total: 10, failed: 3 },
    })
  );
  await keysRail.locator(failedBadge).click(PATIENCE);
  await warning
    .getByText('3 of 10 message keys could not be loaded.', { exact: false })
    .waitFor(PATIENCE);
  assert.equal(await warning.getByRole('button', { name: 'Try Again' }).count(), 0);

  const recover = await open('verify-with-recovery');
  await recover.evaluate(() => {
    window.cryptoDialogs.session({ verified: false, recovery: 'incomplete' });
  });
  await recover.locator('input[name="keyInput"]').fill('a throwaway recovery key');
  await recover.getByRole('button', { name: 'Verify', exact: true }).click(PATIENCE);
  await waitingFor(recover, 'crypto.recover');
  await answer(recover, 'crypto.recover', null);
  await recover
    .getByText('Waiting for the homeserver to confirm device verification.')
    .waitFor(PATIENCE);
  await recover.getByRole('button', { name: 'Close', exact: true }).click(PATIENCE);
  await recover.getByText('The dialog is closed.').waitFor(PATIENCE);

  const completedRecovery = await open('verify-with-recovery');
  await completedRecovery.evaluate(() => {
    window.cryptoDialogs.session({ verified: false, recovery: 'incomplete' });
  });
  await completedRecovery.locator('input[name="keyInput"]').fill('a throwaway recovery key');
  await completedRecovery.getByRole('button', { name: 'Verify', exact: true }).click(PATIENCE);
  await waitingFor(completedRecovery, 'crypto.recover');
  // The device turns verified while the recovery runs on (it reads the key
  // backup's key after verifying the device): the dialog says so at once,
  // and the recovery's own answer keeps it.
  await completedRecovery.evaluate(() => window.cryptoDialogs.session({ verified: true }));
  await completedRecovery.getByText('This device is verified.', { exact: true }).waitFor(PATIENCE);
  await answer(completedRecovery, 'crypto.recover', null);
  await completedRecovery.getByText('This device is verified.', { exact: true }).waitFor(PATIENCE);
  await completedRecovery.evaluate(() => {
    window.cryptoDialogs.session({ verified: false, identityReplaced: true });
  });
  await completedRecovery.getByText(identityReplaced).waitFor(PATIENCE);

  // A recovery that fails shows its failure, also when the device turned
  // verified meanwhile.
  const failedRecovery = await open('verify-with-recovery');
  await failedRecovery.evaluate(() => {
    window.cryptoDialogs.session({ verified: false, recovery: 'incomplete' });
  });
  await failedRecovery.locator('input[name="keyInput"]').fill('a throwaway recovery key');
  await failedRecovery.getByRole('button', { name: 'Verify', exact: true }).click(PATIENCE);
  await waitingFor(failedRecovery, 'crypto.recover');
  await failedRecovery.evaluate(() => window.cryptoDialogs.session({ verified: true }));
  await answer(failedRecovery, 'crypto.recover', null, NETWORK);
  await failedRecovery.getByRole('button', { name: 'Verify', exact: true }).waitFor(PATIENCE);
  assert.equal(
    await failedRecovery.getByText('This device is verified.', { exact: true }).count(),
    0,
    'no success over a failed recovery'
  );

  // While this device's verification is being checked, the key can be typed
  // and the recovery tried.
  const checkingRecovery = await open('verify-with-recovery');
  await checkingRecovery.evaluate(() => {
    window.cryptoDialogs.session({ verified: undefined, recovery: 'incomplete' });
  });
  await checkingRecovery.getByText('Checking this device’s verification.').waitFor(PATIENCE);
  const checkingInput = checkingRecovery.locator('input[name="keyInput"]');
  assert.ok(await checkingInput.isEditable(), 'the key can be typed while checking');
  await checkingInput.fill('a throwaway recovery key');
  await checkingRecovery.getByRole('button', { name: 'Verify', exact: true }).click(PATIENCE);
  await waitingFor(checkingRecovery, 'crypto.recover');

  // --- Every action held on a recheck waits for the answer read now.
  // Set Up Recovery: Continue waits while the verification is checked again,
  // and an answer that this device is not verified takes the form away.
  const setUp = await open('set-up-recovery');
  await setUp.evaluate(() => window.cryptoDialogs.session({ recovery: 'disabled' }));
  const setUpContinue = setUp.getByRole('button', { name: 'Continue' });
  await setUpContinue.waitFor(PATIENCE);
  assert.ok(await setUpContinue.isEnabled(), 'Continue on a device verified now');
  await setUp.evaluate(() => window.cryptoDialogs.session({ verificationChecking: true }));
  await setUp.getByText('Checking this device’s verification.').waitFor(PATIENCE);
  assert.ok(await setUpContinue.isDisabled(), 'Continue waits while it is checked again');
  await setUp.evaluate(() =>
    window.cryptoDialogs.session({ verificationChecking: false, verified: false })
  );
  const notNeeded = setUp.getByTestId('setup-not-needed');
  await notNeeded.getByText('not verified', { exact: false }).waitFor(PATIENCE);
  assert.equal(await setUpContinue.count(), 0, 'no Continue on an unverified device');
  await notNeeded.getByRole('button', { name: 'Verify This Device' }).click(PATIENCE);
  // Recovery is off and this device is not verified: the notice for that.
  await setUp.getByText('Unverified Device', { exact: true }).waitFor(PATIENCE);
  assert.deepEqual(await callsOf(setUp, 'crypto.enableRecovery'), []);

  // Message Keys: Try Again waits while the verification is checked again.
  const retryKeys = await open('message-keys');
  await retryKeys.evaluate(() =>
    window.cryptoDialogs.backup({
      backupAvailable: true,
      recoveryError: 'The backup could not be read.',
    })
  );
  const retryButton = retryKeys.getByRole('button', { name: 'Try Again' });
  await retryButton.waitFor(PATIENCE);
  assert.ok(await retryButton.isEnabled());
  await retryKeys.evaluate(() => window.cryptoDialogs.gap('session'));
  await retryKeys.waitForFunction(
    () => document.querySelector('button[disabled]')?.textContent === 'Try Again',
    null,
    PATIENCE
  );
  assert.ok(await retryButton.isDisabled(), 'Try Again waits for the session read again');
  await retryKeys.evaluate(() => window.cryptoDialogs.resume('session'));
  await retryButton.and(retryKeys.locator(':enabled')).waitFor(PATIENCE);
  await retryKeys.evaluate(() => window.cryptoDialogs.session({ verificationChecking: true }));
  await retryButton.and(retryKeys.locator(':disabled')).waitFor(PATIENCE);
  assert.deepEqual(await callsOf(retryKeys, 'crypto.restoreBackup'), []);

  // Devices: the Set Up Recovery and Verify buttons wait too.
  const needs = await open('devices');
  const needsSecurity = needs.getByTestId('device-security');
  await needs.evaluate(() => window.cryptoDialogs.session({ recovery: 'disabled' }));
  const setUpButton = needsSecurity.getByRole('button', { name: 'Set Up Recovery' });
  await setUpButton.waitFor(PATIENCE);
  assert.ok(await setUpButton.isEnabled());
  await needs.evaluate(() => window.cryptoDialogs.session({ verificationChecking: true }));
  await setUpButton.and(needs.locator(':disabled')).waitFor(PATIENCE);
  await setUpButton.click({ force: true }).catch(() => undefined);
  assert.equal(await needs.getByRole('button', { name: 'Continue' }).count(), 0);
  await needs.evaluate(() =>
    window.cryptoDialogs.session({
      verificationChecking: false,
      recovery: 'enabled',
      verified: false,
    })
  );
  const verifyButton = needsSecurity.getByRole('button', { name: 'Verify', exact: true });
  await verifyButton.waitFor(PATIENCE);
  assert.ok(await verifyButton.isEnabled());
  await needs.evaluate(() => window.cryptoDialogs.gap('session'));
  await verifyButton.and(needs.locator(':disabled')).waitFor(PATIENCE);
  await needs.evaluate(() => window.cryptoDialogs.resume('session'));
  await verifyButton.and(needs.locator(':enabled')).waitFor(PATIENCE);

  for (const page of [
    failedRecovery,
    checkingRecovery,
    verify,
    relogin,
    reset,
    finish,
    stalled,
    replaced,
    unreadable,
    reread,
    devices,
    completed,
    keys,
    recover,
    completedRecovery,
    setUp,
    retryKeys,
    needs,
  ]) {
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      staleAnswerHidden: true,
      askedDeviceAgain: true,
      undeliveredCancelShown: true,
      resetCancelScoped: true,
      stagedKeyRead: true,
      keyKeptElsewhere: true,
      unreadableBackupKept: true,
      staleDeleteHidden: true,
      providerPagesOpened: true,
      lostVerificationShown: true,
      unconfirmedRecoveryClosable: true,
    })
  );
} catch (error) {
  // What each page showed when the suite stopped.
  const shownText = await Promise.all(
    pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => '(closed)'))
  );
  console.error(JSON.stringify({ shown: shownText, errors }, null, 2));
  throw error;
} finally {
  await browser.close();
}
