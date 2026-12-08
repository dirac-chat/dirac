// Drives a failed upload of room keys to the key backup in the real app
// against a real homeserver. The device reaches the homeserver through a gate
// the suite runs, sets recovery up, and writes in an encrypted room while the
// gate refuses every upload of room keys with 503 for eight seconds from the
// first one it refuses: an upload tried again at once, for a room key that
// came meanwhile, is refused too. Settings > Devices, opened after the
// failure, says that some keys could not be backed up; with no new room key
// to start it, the upload is tried again by itself after a wait, the key
// reaches the backup and the warning goes away. It needs what the `app` suite needs, and an account that
// has never used encryption; see the README.

import assert from 'node:assert/strict';
import http from 'node:http';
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

const PATIENCE = { timeout: 60_000 };
const WARNING = 'Some keys could not be backed up. They are tried again later.';

const errors = [];
const consoleLines = [];
const pages = [];

/** How long the gate refuses uploads of room keys, from the first refused. */
const REFUSE_FOR = 8_000;

/**
 * A gate in front of the homeserver: once armed, it answers every upload of
 * room keys to the backup with 503 for `REFUSE_FOR` from the first one, and
 * records each upload's answer and time.
 */
let armed = false;
let refusingSince;
const uploads = [];
const uploadTimes = [];
const upstreamAgent = new http.Agent();
const gate = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://gate');
  const answer = (status, body) => {
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    response.end(JSON.stringify(body));
  };
  if (url.pathname.startsWith('/.well-known/')) {
    answer(404, { errcode: 'M_NOT_FOUND' });
    return;
  }
  const keyUpload = request.method === 'PUT' && /\/room_keys\/keys$/.test(url.pathname);
  if (keyUpload) uploadTimes.push(Date.now());
  if (keyUpload && armed) refusingSince ??= Date.now();
  if (keyUpload && refusingSince !== undefined && Date.now() - refusingSince < REFUSE_FOR) {
    uploads.push(503);
    answer(503, { errcode: 'M_UNKNOWN', error: 'refused by the suite' });
    return;
  }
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
      if (keyUpload) uploads.push(reply.statusCode);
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

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const roomId = await outside.createRoom({
    name: 'Logbook',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });

  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [gated],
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
  await page.goto(`${base}/#/login/${encodeURIComponent(gated)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  // Recovery, and with it the key backup, is set up.
  await page.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await page.getByTestId('recovery-tab').click();
  const setup = page.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByText('Show', { exact: true }).click(PATIENCE);
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version !== undefined;
  }, PATIENCE);

  // Uploads of room keys are refused for a while, and a message makes a new
  // room key.
  armed = true;
  const refusedFrom = uploads.length;
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, roomId);
  await page.getByTestId('room-title').getByText('Logbook', { exact: true }).waitFor(PATIENCE);
  await say(page, 'The keeper logs a storm at dusk');
  await page
    .getByTestId('timeline')
    .getByText('The keeper logs a storm at dusk', { exact: true })
    .waitFor(PATIENCE);
  await eventually(async () => uploads.length > refusedFrom, PATIENCE);
  // Settings is opened after the failure was told.
  await page.waitForTimeout(1_000);

  // Settings says so while the upload waits for its next try.
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  const warning = page.getByText(WARNING, { exact: true });
  await warning.waitFor(PATIENCE);
  console.log('Upload retry: warning shown after refused uploads', uploads.slice(refusedFrom));

  // With no new room key, the upload is tried again by itself, the key
  // reaches the backup, and the warning goes away.
  await warning.waitFor({ state: 'detached', timeout: 90_000 });
  const after = uploads.slice(refusedFrom);
  const times = uploadTimes.slice(refusedFrom).map((time) => time - refusingSince);
  console.log('Upload retry: uploads since the refusal', after, 'at (ms)', times);
  assert.equal(after[0], 503);
  const through = after.indexOf(200);
  assert.ok(through > 0, 'an upload after the refused ones went through');
  assert.ok(times[through] >= REFUSE_FOR, 'it came after the refusals, by itself');
  const version = await outside.get('/room_keys/version');
  assert.ok(version.count >= 1, `the backup holds the room key (${version.count})`);
  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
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
  console.log(JSON.stringify({ browser: browserName, uploads }));
} finally {
  await browser.close();
  gate.close();
  gate.closeAllConnections();
  upstreamAgent.destroy();
}
