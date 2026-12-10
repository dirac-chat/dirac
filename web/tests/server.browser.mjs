// Drives the web client as a Dirac server (backend/host-server) serves it:
// the server's own sign-in page, two tabs on the one backend, every tab
// closed while messages arrive and a tab opened again, and a tab that rides
// out a restart of the server. The suite starts the server itself, so it
// needs the server's binary and a production build of the web client; see
// the README.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, png, say } from './support/homeserver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
if (!homeserver || accounts.length < 2 || !binary) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const port = Number(process.env.SERVER_TEST_PORT ?? 8097);
const base = `http://127.0.0.1:${port}`;
const PATIENCE = { timeout: 60_000 };
const SECRET = 'correct horse battery staple, for tests only';

const folder = await mkdtemp(join(tmpdir(), 'dirac-server-suite-'));
const secretFile = join(folder, 'secret');
await writeFile(secretFile, `${SECRET}\n`, { mode: 0o600 });

/** What the server wrote, for a failure's report. */
const serverLog = [];
/** @type {import('node:child_process').ChildProcess | undefined} */
let server;

const startServer = async () => {
  server = spawn(binary, [], {
    env: {
      ...process.env,
      DIRAC_SERVER_LISTEN: `127.0.0.1:${port}`,
      DIRAC_SERVER_DATA: join(folder, 'data'),
      DIRAC_SERVER_WEB: web,
      DIRAC_SERVER_SECRET_FILE: secretFile,
      DIRAC_SERVER_DEVICE_NAME: 'Dirac server (suite)',
      RUST_LOG: process.env.RUST_LOG ?? 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [server.stdout, server.stderr]) {
    stream?.on('data', (chunk) => serverLog.push(String(chunk)));
  }
  await eventually(
    async () => (await fetch(`${base}/_dirac/health`).catch(() => undefined))?.ok === true,
    PATIENCE
  );
};

const stopServer = async () => {
  const running = server;
  server = undefined;
  if (!running || running.exitCode !== null) return;
  running.kill('SIGTERM');
  await once(running, 'exit');
};

const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');
const errors = [];
const consoleLines = [];
const failed = [];
/** What the server answered for, from any tab. */
const served = [];

/** A tab of `context`, with its errors and console kept for a failure's report. */
const tab = async (context, label) => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
  page.on('console', (message) =>
    consoleLines.push(`${label} ${message.type()}: ${message.text()}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400) failed.push(`${label} ${response.status()} ${response.url()}`);
    else served.push(response.url());
  });
  await page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);
  return page;
};

const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`);

/** Opens `roomId` from the home list and waits for its timeline. */
const openRoom = async (page, roomId, name) => {
  await page.goto(`${base}/#/home/`);
  await row(page, roomId).getByText(name, { exact: true }).click(PATIENCE);
  await page.getByTestId('room-title').getByText(name).waitFor(PATIENCE);
};

/** On the server's sign-in page (a redirect keeps the address's fragment). */
const onSignIn = (url) => url.pathname === '/_dirac/signin';

const lostBanner = (page) => page.getByText('Connection to the Dirac server lost! Reconnecting...');

const run = async () => {
  await startServer();
  const context = await browser.newContext();
  const first = await tab(context, 'first');

  // Without a session the server answers with its own sign-in page, and the
  // app behind it gets nothing.
  await first.goto(`${base}/`);
  await first.waitForURL(onSignIn, PATIENCE);
  const blocked = await fetch(`${base}/_dirac/media/x/download/example.org/abc`);
  assert.equal(blocked.status, 401);

  // A wrong secret is refused and the form stays.
  await first.locator('input[name="secret"]').fill('not the secret at all');
  await first.getByRole('button', { name: 'Sign in' }).click();
  await first.getByText('That is not the secret.').waitFor(PATIENCE);

  // The right one opens the app, which has no account yet.
  await first.locator('input[name="secret"]').fill(SECRET);
  await first.getByRole('button', { name: 'Sign in' }).click();
  await first.waitForURL(/#\/login\//, PATIENCE);

  // Signing in to a Matrix account happens in the server's backend.
  await first.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await first.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await first.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await first.getByRole('button', { name: 'Login', exact: true }).click();
  await first.waitForURL(/#\/home\//, PATIENCE);

  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const name = `Server suite ${Date.now().toString(36)}`;
  const roomId = await me.createRoom({ name, preset: 'public_chat' });
  await friend.join(roomId);
  await row(first, roomId).getByText(name, { exact: true }).waitFor(PATIENCE);

  // A space's picture comes through the server, which holds the account's
  // token: the page never has it, and there is no service worker.
  const space = await me.createRoom({
    name: 'Server space',
    creation_content: { type: 'm.space' },
  });
  const picture = await me.upload(png(96, [200, 120, 40]));
  await me.setState(space, 'm.room.avatar', '', { url: picture });
  const avatar = first
    .locator(`button[data-id="${space}"]`)
    .locator('img[data-image-loaded="true"]');
  await avatar.waitFor(PATIENCE);
  assert.ok(await avatar.evaluate((img) => img.naturalWidth > 0));
  assert.ok(
    served.some((url) => url.includes('/_dirac/media/')),
    'the picture did not come from the server'
  );
  assert.equal(
    await first.evaluate(
      async () => (await navigator.serviceWorker?.getRegistrations())?.length ?? 0
    ),
    0
  );

  // A second tab is the same backend: it needs no sign-in, and what one tab
  // sends the other shows.
  const second = await tab(context, 'second');
  await openRoom(second, roomId, name);
  await openRoom(first, roomId, name);
  await say(first, 'sent from the first tab');
  await second.getByText('sent from the first tab').waitFor(PATIENCE);
  await say(second, 'and from the second');
  await first.getByText('and from the second').waitFor(PATIENCE);

  // With every tab closed the server stays signed in and keeps syncing:
  // messages sent meanwhile are there when a tab opens again.
  await first.close();
  await second.close();
  await friend.send(roomId, 'sent while no tab was open');
  const unread = await me.latest(roomId, 1);
  assert.equal(unread[0]?.content?.body, 'sent while no tab was open');
  const again = await tab(context, 'again');
  await openRoom(again, roomId, name);
  await again.getByText('sent while no tab was open').waitFor(PATIENCE);
  await again.getByText('sent from the first tab').waitFor(PATIENCE);

  // The server restarts under an open tab: the tab says it lost the server,
  // takes up again by itself when it is back, and shows what came meanwhile.
  await stopServer();
  await lostBanner(again).waitFor(PATIENCE);
  await friend.send(roomId, 'sent while the server was down');
  await startServer();
  await lostBanner(again).waitFor({ state: 'detached', ...PATIENCE });
  await again.getByText('sent while the server was down').waitFor(PATIENCE);
  await say(again, 'sent after the restart');
  await eventually(
    async () =>
      (
        await friend.latest(roomId, 5)
      ).some((event) => event.content?.body === 'sent after the restart'),
    PATIENCE
  );

  // Signing out of the server ends the session of every tab of it.
  const response = await again.evaluate(
    async () => (await fetch('/_dirac/signout', { method: 'POST' })).status
  );
  assert.ok(response === 200 || response === 303, `sign-out answered ${response}`);
  const signedOut = await tab(context, 'signed out');
  await signedOut.goto(`${base}/`);
  await signedOut.waitForURL(onSignIn, PATIENCE);
  await again.waitForURL(onSignIn, PATIENCE);

  // Another browser has no session at all.
  const stranger = await browser.newContext();
  const elsewhere = await stranger.newPage();
  await elsewhere.goto(`${base}/#/home/`);
  await elsewhere.waitForURL(onSignIn, PATIENCE);
  await stranger.close();
  await context.close();
};

try {
  await run();
  assert.deepEqual(errors, []);
  console.log('server: all cases passed');
} catch (error) {
  console.error(error);
  console.error('--- page errors\n' + errors.join('\n'));
  console.error('--- failed responses\n' + failed.join('\n'));
  console.error('--- console (last 60)\n' + consoleLines.slice(-60).join('\n'));
  console.error(
    '--- server (last 40 lines)\n' + serverLog.join('').split('\n').slice(-40).join('\n')
  );
  process.exitCode = 1;
} finally {
  await stopServer();
  await browser.close();
  await rm(folder, { recursive: true, force: true });
}
