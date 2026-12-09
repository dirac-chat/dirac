// Drives the automatic restore of the key backup in the real app against a
// real homeserver, with two browsers as two devices of one account. The
// first device sets recovery up, writes in an encrypted room and closes, so
// that the room's key is in the backup alone. The second reaches the
// homeserver through a gate the suite runs, opens recovery and is refused
// every room key of a single room or message from the backup: it
// reads the old messages and finds them with the search only because it
// started restoring the whole backup before opening the room. It can inspect
// an unreadable row while the response is held. Restore Backup on the Devices
// page still fetches it again. It needs what the `app`
// suite needs, and an account that has never used encryption; see the README.

import assert from 'node:assert/strict';
import http from 'node:http';
import { holdRequests } from './support/matrixProxy.mjs';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  device,
  eventually,
  keepLinkPreviewsOff,
  say,
  signInPrompt,
} from './support/homeserver.mjs';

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
const MESSAGES = ['The keeper logs a storm at dusk', 'The keeper logs calm seas at dawn'];

const errors = [];
const consoleLines = [];
const pages = [];

/**
 * A gate in front of the homeserver, for the second device: every room key
 * of a single room or message is refused, as if the backup held none, and
 * each request for the whole backup is counted. It stands between the
 * browser and the homeserver, so it sees what any engine's backend worker
 * asks, shared or not.
 */
const whole = [];
let secretStarted;
let secretRequests = 0;
let secret = holdRequests();
let refuseSecret = false;
let refuseBackupInfo = false;
let refusedBackupInfo = 0;
const download = holdRequests();
let replaceDownload;
const upstreamAgent = new http.Agent();
const gate = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://gate');
  const answer = (status, body) => {
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    response.end(JSON.stringify(body));
  };
  // Discovery stays with the gate's address.
  if (url.pathname.startsWith('/.well-known/')) {
    answer(404, { errcode: 'M_NOT_FOUND' });
    return;
  }
  if (refuseBackupInfo && request.method === 'GET' && url.pathname.endsWith('/room_keys/version')) {
    refusedBackupInfo += 1;
    answer(403, { errcode: 'M_FORBIDDEN', error: 'the backup version could not be read' });
    return;
  }
  if (request.method === 'GET' && url.pathname.endsWith('/account_data/m.megolm_backup.v1')) {
    secretStarted ??= Date.now();
    secretRequests += 1;
    await secret.pending;
    if (refuseSecret) {
      answer(403, { errcode: 'M_FORBIDDEN', error: 'refused by the suite' });
      return;
    }
  }
  if (request.method === 'GET' && url.pathname.includes('/room_keys/keys')) {
    if (url.pathname.split('/room_keys/keys')[1]) {
      answer(404, { errcode: 'M_NOT_FOUND', error: 'refused by the suite' });
      return;
    }
    const asked = { version: url.searchParams.get('version'), answered: false };
    whole.push(asked);
    await download.pending;
    if (replaceDownload) {
      answer(200, replaceDownload);
      asked.answered = true;
      return;
    }
    response.on('finish', () => {
      asked.answered = true;
    });
  }
  if (response.destroyed) return;
  const upstream = new URL(homeserver);
  const forwarded = http.request(
    {
      agent: upstreamAgent,
      host: upstream.hostname,
      port: upstream.port,
      method: request.method,
      path: request.url,
      headers: { ...request.headers, host: upstream.host },
    },
    (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    }
  );
  forwarded.on('error', () => response.destroy());
  response.on('close', () => forwarded.destroy());
  request.pipe(forwarded);
});
await new Promise((resolve) => {
  gate.listen({ port: 0, host: '127.0.0.1' }, () => resolve(undefined));
});
const gated = `http://127.0.0.1:${
  /** @type {import('node:net').AddressInfo} */ (gate.address()).port
}`;

/**
 * A browser of its own: to the homeserver, or to `server`, another device of
 * the account.
 */
const newDevice = async (server = homeserver) => {
  const context = await browser.newContext();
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
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);

  await page.goto(`${base}/#/login/${encodeURIComponent(server)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

let indexState = 'available';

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

  // The second device reaches the homeserver through the gate.
  const second = await newDevice(gated);

  // It opens recovery from the prompt its sign-in opens, and starts
  // restoring the whole backup before the room is opened.
  const verify = signInPrompt(second);
  await verify.locator('input[name="keyInput"]').waitFor(PATIENCE);
  await verify.locator('input[name="keyInput"]').fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await eventually(async () => secretStarted !== undefined, PATIENCE);
  const completed = second.locator('[data-testid="recovery-dialog"][data-phase="done"]');
  await completed.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  const keysTab = second.locator('[data-testid="recovery-tab"][data-need="keys"]');
  await keysTab.waitFor(PATIENCE);
  console.log(
    'Recovery Key: verified rail after the backup secret was requested (ms)',
    Date.now() - secretStarted
  );
  // The prompt is the dialog that says so, without "Continue for now".
  await completed.getByRole('button', { name: 'Done', exact: true }).click();
  await keysTab.click();
  const status = second.getByTestId('message-keys-dialog');
  await status.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  assert.equal(await status.getByRole('button', { name: 'Verify', exact: true }).count(), 0);
  await status.getByRole('button', { name: 'Done', exact: true }).click();
  secret.release();

  await eventually(async () => whole.length > 0, PATIENCE);
  await second.reload();
  await keysTab.waitFor(PATIENCE);
  await keysTab.click();
  await status.getByText('Message keys are still loading', { exact: false }).waitFor(PATIENCE);
  await status.getByRole('button', { name: 'Done', exact: true }).click();
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Devices', exact: true }).click();
  const security = second.getByTestId('device-security');
  await security.getByText('Verified', { exact: true }).waitFor(PATIENCE);
  await security.getByText('Message keys are still loading', { exact: false }).waitFor(PATIENCE);
  assert.equal(await security.getByRole('button', { name: 'Verify', exact: true }).count(), 0);
  await second.getByTestId('backup-restore-progress').waitFor(PATIENCE);
  await second.keyboard.press('Escape');

  // Inspect a real encrypted row while its key is still in the held backup.
  await roomRow(second).click(PATIENCE);
  const sealed = (await outside.latest(vault)).find((event) => event.type === 'm.room.encrypted');
  assert.ok(sealed, 'the message has an encrypted server event');
  const row = second.locator(`[data-message-id="${sealed.event_id}"]`);
  await row.hover(PATIENCE);
  await row.getByRole('button', { name: 'Message options', exact: true }).click(PATIENCE);
  const viewSource = second.getByRole('button', { name: 'View Source', exact: true });
  assert.equal(await viewSource.count(), 0, 'Developer Tools is off');
  await second.keyboard.press('Escape');
  await second.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
    localStorage.setItem('settings', JSON.stringify({ ...settings, developerTools: true }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
  });
  await row.hover(PATIENCE);
  await row.getByRole('button', { name: 'Message options', exact: true }).click(PATIENCE);
  await viewSource.click(PATIENCE);
  const copy = second.getByRole('button', { name: 'Copy All', exact: true });
  await copy.waitFor(PATIENCE);
  const json = (await second.locator('pre:visible').allTextContents()).join('\n');
  const details = JSON.parse(json);
  assert.equal(details.eventId, sealed.event_id);
  assert.equal(details.sessionId, sealed.content.session_id);
  assert.equal(details.sessionInStore, false);
  assert.equal(details.firstKnownIndex, null);
  assert.equal(details.deviceVerified, true);
  assert.equal(details.cacheState, 'unableToDecrypt');
  assert.equal(details.decryptionError, 'missingMegolmSession');
  assert.equal(typeof details.messageIndex, 'number');
  assert.equal(typeof details.timelineCause, 'string');
  assert.doesNotMatch(json, /ciphertext|session_key|senderKey|m\.room\.encrypted/);
  if (browserName === 'chromium') {
    await second.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await copy.click(PATIENCE);
    assert.deepEqual(
      JSON.parse(await second.evaluate(() => navigator.clipboard.readText())),
      details
    );
  }
  await second.keyboard.press('Escape');

  download.release();

  const version = (await outside.get('/room_keys/version')).version;
  await keysTab.waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(
    whole.some((asked) => asked.answered),
    'the backup was fetched'
  );
  assert.ok(
    whole.every((asked) => asked.version === version),
    'the current backup was fetched'
  );
  const automaticRequests = whole.length;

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
  assert.equal(whole.length, automaticRequests + 1, 'Restore Backup fetches the backup again');

  // The key stays readable on this device when the backup's answer has
  // extra entries that cannot be imported. Refuse only the answer through
  // the gate so the homeserver's backup itself stays intact.
  const intact = await outside.get(`/room_keys/keys?version=${encodeURIComponent(version)}`);
  const room = intact.rooms[vault];
  const known = Object.values(room.sessions)[0];
  const broken = {
    ...known,
    session_data: { ...known.session_data, mac: 'AAAAAAAAAAA' },
  };
  replaceDownload = structuredClone(intact);
  replaceDownload.rooms[vault].sessions['bad-mac'] = broken;
  replaceDownload.rooms[vault].sessions['bad-envelope'] = {};
  const count = Object.values(intact.rooms).reduce(
    (total, entry) => total + Object.keys(entry.sessions).length,
    2
  );
  const firstFailure = `This device is verified. 2 of ${count} message keys could not be loaded.`;
  await backup.getByLabel('Backup Options').click();
  await second
    .locator('button[aria-disabled="false"]', { hasText: 'Restore Backup' })
    .click(PATIENCE);
  await security.getByText(firstFailure, { exact: true }).waitFor(PATIENCE);
  await second.keyboard.press('Escape');
  assert.equal(await second.locator('[data-testid="recovery-tab"][data-keys="failed"]').count(), 0);
  await second.getByTestId('timeline').getByText(MESSAGES[0], { exact: true }).waitFor(PATIENCE);
  assert.equal((await outside.get('/room_keys/version')).version, version);
  replaceDownload = undefined;

  // Keep the third device's recovery under the gate by closing the device
  // that could independently send it the backup secret.
  await second.context().close();

  // The device signs itself before the request for the backup secret returns.
  // Closing success must leave a later error visible from the rail.
  secret = holdRequests();
  refuseSecret = true;
  const third = await newDevice(gated);
  const thirdVerify = signInPrompt(third);
  await thirdVerify.locator('input[name="keyInput"]').waitFor(PATIENCE);
  await thirdVerify.locator('input[name="keyInput"]').fill(recoveryKey);
  await thirdVerify.getByRole('button', { name: 'Verify', exact: true }).click();
  const thirdDone = third.locator('[data-testid="recovery-dialog"][data-phase="done"]');
  await thirdDone.waitFor(PATIENCE);
  await thirdDone.getByRole('button', { name: 'Done', exact: true }).click();
  secret.release();
  await third.locator('[data-testid="recovery-tab"][data-keys="failed"]').click(PATIENCE);
  const failed = third.getByTestId('message-keys-dialog');
  await failed.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  // Retry while already verified. The command failure must still be shared
  // after closing the form.
  await failed.getByRole('button', { name: 'Enter Recovery Key', exact: true }).click(PATIENCE);
  const previousRequests = secretRequests;
  secret = holdRequests();
  const thirdRecover = third.getByTestId('recovery-dialog');
  await thirdRecover.locator('input[name="keyInput"]').fill(recoveryKey);
  await thirdRecover.getByRole('button', { name: 'Recover', exact: true }).click();
  await eventually(async () => secretRequests > previousRequests, PATIENCE);
  refuseBackupInfo = true;
  secret.release();
  await thirdRecover.getByRole('button', { name: 'Close', exact: true }).click(PATIENCE);
  const errorRail = third.locator('[data-testid="recovery-tab"][data-keys="failed"]');
  await errorRail.waitFor(PATIENCE);
  await eventually(async () => refusedBackupInfo > 0, PATIENCE);

  // Read the synchronized preference and the shared error independently of
  // the rail. Re-enabling the preference can leave recovery already complete.
  await third.evaluate(async (account) => {
    const { BackendClient } = await import('/src/backend/client');
    const { Replica } = await import('/src/backend/replica');
    const { WebTransport } = await import('/src/backend/webTransport');
    const replica = new Replica(new BackendClient(new WebTransport()));
    const choice = replica.store('accountData', { type: 'm.key_backup' }, account, undefined);
    const backup = replica.store('keyBackup', {}, account, undefined);
    replica.retain(choice);
    replica.retain(backup);
    Object.assign(window, {
      diracBackupProbe: () => ({ choice: choice.get(), backup: backup.get() }),
    });
  }, outside.userId);
  await third.waitForFunction(
    () => !!Reflect.get(window, 'diracBackupProbe')().backup?.recoveryError,
    undefined,
    PATIENCE
  );
  const preference = `/user/${encodeURIComponent(outside.userId)}/account_data/m.key_backup`;
  refuseBackupInfo = false;
  await outside.put(preference, { enabled: false });
  await errorRail.waitFor({ state: 'detached', ...PATIENCE });
  await third.waitForFunction(
    () => {
      const { choice, backup } = Reflect.get(window, 'diracBackupProbe')();
      return choice?.enabled === false && !!backup && !backup.recoveryError;
    },
    undefined,
    PATIENCE
  );
  await outside.put(preference, { enabled: true });
  await third.waitForFunction(
    () => {
      const { choice, backup } = Reflect.get(window, 'diracBackupProbe')();
      return choice?.enabled === true && !!backup && !backup.recoveryError;
    },
    undefined,
    PATIENCE
  );
  assert.equal(await errorRail.count(), 0);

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
    JSON.stringify({
      browser: browserName,
      restoredByItself: true,
      readable: true,
      index: indexState,
      found: indexState === 'available',
      restoreAgain: true,
    })
  );
} finally {
  secret.release();
  download.release();
  await browser.close();
  gate.close();
  gate.closeAllConnections();
  upstreamAgent.destroy();
}
