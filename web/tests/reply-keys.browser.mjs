// A reply line whose message could not be decrypted, in the real app against
// a real homeserver, with two browsers as two devices of one account. The
// first device sets recovery up, writes a message in an encrypted room and
// closes; far more messages and a reply to it follow. The second reaches the
// homeserver through a gate that holds the key backup's download and refuses
// the keys of single rooms or messages: its reply line shows the message
// undecryptable, the room is closed for a second one whose reply line's
// message is still being fetched when the keys arrive: that line shows its
// message once the fetch answers, and the reply line of the first room opened
// again shows its message. It needs what the `app` suite needs, and an
// account that has never used encryption; see the README.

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
const FILLERS = 120;
const QUESTION = 'The lighthouse keeper asks for the tide table';
const QUESTION2 = 'The pier master asks when the ferry leaves';
const FAILED = 'Failed to load message';

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page[]} */
const pages = [];

// The gate in front of the homeserver for the second device: the backup's
// whole download is held, the keys of single rooms or messages refused; and
// the fetch of one message (`heldEvent`) held until `heldFetch` is released.
const download = holdRequests();
let downloads = 0;
const heldFetch = holdRequests();
let heldEvent;
let heldFetches = 0;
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
  if (url.pathname.startsWith('/.well-known/')) {
    answer(404, { errcode: 'M_NOT_FOUND' });
    return;
  }
  if (request.method === 'GET' && url.pathname.includes('/room_keys/keys')) {
    if (url.pathname.split('/room_keys/keys')[1]) {
      answer(404, { errcode: 'M_NOT_FOUND', error: 'refused by the suite' });
      return;
    }
    downloads += 1;
    await download.pending;
  }
  const path = decodeURIComponent(url.pathname);
  if (
    request.method === 'GET' &&
    heldEvent &&
    (path.endsWith(`/event/${heldEvent}`) || path.includes(`/context/${heldEvent}`))
  ) {
    heldFetches += 1;
    await heldFetch.pending;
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

/** A browser of its own: to the homeserver, or to `server`. */
const newDevice = async (server = homeserver) => {
  const context = await browser.newContext();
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

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const vault = await outside.createRoom({
    name: 'Tide log',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const pier = await outside.createRoom({
    name: 'Pier log',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const roomRow = (page) =>
    page.locator(`[data-room-id="${vault}"]:not([data-testid])`).getByText('Tide log', {
      exact: true,
    });

  // The first device sets recovery up, writes the question, waits until the
  // backup holds its key, and closes.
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
  await first.getByTestId('room-title').getByText('Tide log', { exact: true }).waitFor(PATIENCE);
  await say(first, QUESTION);
  await first.getByTestId('timeline').getByText(QUESTION, { exact: true }).waitFor(PATIENCE);
  const sealed = (await outside.latest(vault)).find((event) => event.type === 'm.room.encrypted');
  assert.ok(sealed, 'the question has an encrypted server event');
  // A second question in another room, under a key of its own.
  await first
    .locator(`[data-room-id="${pier}"]:not([data-testid])`)
    .getByText('Pier log', { exact: true })
    .click();
  await first.getByTestId('room-title').getByText('Pier log', { exact: true }).waitFor(PATIENCE);
  await say(first, QUESTION2);
  await first.getByTestId('timeline').getByText(QUESTION2, { exact: true }).waitFor(PATIENCE);
  const sealed2 = (await outside.latest(pier)).find((event) => event.type === 'm.room.encrypted');
  assert.ok(sealed2, 'the second question has an encrypted server event');
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 1;
  }, PATIENCE);
  await first.context().close();

  // Far more than the room shows when it opens, and the reply.
  for (let index = 1; index <= FILLERS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await outside.send(vault, `tide ${index}`);
  }
  await outside.sendEvent(vault, 'm.room.message', {
    msgtype: 'm.text',
    body: 'High water at six',
    'm.relates_to': { 'm.in_reply_to': { event_id: sealed.event_id } },
  });
  for (let index = 1; index <= FILLERS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await outside.send(pier, `berth ${index}`);
  }
  await outside.sendEvent(pier, 'm.room.message', {
    msgtype: 'm.text',
    body: 'At noon',
    'm.relates_to': { 'm.in_reply_to': { event_id: sealed2.event_id } },
  });
  heldEvent = sealed2.event_id;

  // The second device verifies itself with the Recovery Key; the backup's
  // download stays held.
  const second = await newDevice(gated);
  const verify = signInPrompt(second);
  await verify.locator('input[name="keyInput"]').waitFor(PATIENCE);
  await verify.locator('input[name="keyInput"]').fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  const completed = second.locator('[data-testid="recovery-dialog"][data-phase="done"]');
  await completed.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await completed.getByRole('button', { name: 'Done', exact: true }).click();
  await eventually(async () => downloads > 0, PATIENCE);

  // The reply line shows the question undecryptable.
  await roomRow(second).click(PATIENCE);
  const timeline = second.getByTestId('timeline');
  const line = timeline
    .locator('[data-item-id]')
    .filter({ has: second.getByText('High water at six', { exact: true }) })
    .locator(`button[data-event-id="${sealed.event_id}"]`);
  await eventually(async () => {
    const shown = ((await line.textContent().catch(() => null)) ?? '').trim();
    assert.ok(!shown.includes(FAILED), 'an undecryptable message is not shown as failed');
    return shown.length > 0 && !shown.includes(QUESTION);
  }, PATIENCE);

  // The room is closed for another, whose reply line's message is being
  // fetched when the keys arrive.
  await second
    .locator(`[data-room-id="${pier}"]:not([data-testid])`)
    .getByText('Pier log', { exact: true })
    .click(PATIENCE);
  await second.getByTestId('room-title').getByText('Pier log', { exact: true }).waitFor(PATIENCE);
  await eventually(async () => heldFetches > 0, PATIENCE);
  download.release();
  await second
    .locator('[data-testid="recovery-tab"][data-need="keys"]')
    .waitFor({ state: 'detached', ...PATIENCE });

  // The fetch answers after the keys came: its line shows the question,
  // without the room being opened again.
  heldFetch.release();
  await second
    .getByTestId('timeline')
    .locator('[data-item-id]')
    .filter({ has: second.getByText('At noon', { exact: true }) })
    .locator(`button[data-event-id="${sealed2.event_id}"]`)
    .getByText(QUESTION2)
    .waitFor(PATIENCE);

  // Opened again, the first room's reply line shows its question.
  await roomRow(second).click(PATIENCE);
  await line.getByText(QUESTION).waitFor(PATIENCE);
};

try {
  try {
    await run();
  } catch (error) {
    // eslint-disable-next-line no-restricted-syntax
    for (const page of pages) {
      if (!page.isClosed()) {
        // eslint-disable-next-line no-await-in-loop
        const shown = await page.evaluate(() => document.body.innerText).catch(() => '');
        console.error(['PAGE', shown.slice(-2000)].join(': '));
      }
    }
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({ browser: browserName, keysWhileClosed: true, keysWhileFetched: true })
  );
} finally {
  await browser.close();
  gate.close();
  gate.closeAllConnections();
  upstreamAgent.destroy();
}
