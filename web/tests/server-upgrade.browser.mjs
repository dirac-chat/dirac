// A Dirac server upgraded over data an earlier version kept under the store
// key's first scheme: the earlier server signs an account in and keeps a
// room's history, then this version starts on the same data folder with the
// same key. The account is still signed in, as the same device, with its
// history, and new messages still arrive. The suite starts both servers
// itself; see the README.

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { SERVER_SECRET, diracServer, onServerSignIn } from './support/diracServer.mjs';
import { device, eventually, say } from './support/homeserver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
const oldBinary = process.env.DIRAC_SERVER_OLD_BIN;
if (!homeserver || accounts.length < 2 || !binary || !oldBinary) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_SERVER_OLD_BIN, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const oldWeb = resolve(process.env.DIRAC_SERVER_OLD_WEB ?? web);
const port = Number(process.env.SERVER_TEST_PORT ?? 8097);
const PATIENCE = { timeout: 60_000 };

const server = await diracServer({ binary: oldBinary, web: oldWeb, port, storeKey: true });
const { base } = server;
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');
const errors = [];

/** The marker the server keeps beside its data. */
const marker = async () => JSON.parse(await readFile(join(server.data, 'store-key.json'), 'utf8'));

/** Every file under `dir`. */
const files = async (dir) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

/** The SDK's store files kept as plain SQLite files. */
const plainStores = async () => {
  const stores = (await files(join(server.data, 'backend', 'stores'))).filter((file) =>
    file.endsWith('.sqlite3')
  );
  const heads = await Promise.all(
    stores.map(async (file) => (await readFile(file)).subarray(0, 16).toString('latin1'))
  );
  return stores.filter((_, index) => heads[index] === 'SQLite format 3\0');
};

const run = async () => {
  await server.start();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);

  // The earlier server: its own sign-in, then an account's.
  await page.goto(`${base}/`);
  await page.waitForURL(onServerSignIn, PATIENCE);
  await page.locator('input[name="secret"]').fill(SERVER_SECRET);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);

  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stamp = Date.now().toString(36);
  const name = `Upgrade suite ${stamp}`;
  const roomId = await friend.createRoom({ name, preset: 'public_chat' });
  await me.join(roomId);
  const before = `Before the upgrade ${stamp}`;
  await friend.send(roomId, before);
  const row = page.locator(`[data-room-id="${roomId}"]`);
  await row.getByText(name, { exact: true }).click(PATIENCE);
  await page.getByText(before).waitFor(PATIENCE);
  const mine = `Sent through the earlier server ${stamp}`;
  await say(page, mine);
  await eventually(
    async () => (await friend.latest(roomId)).some((event) => event.content?.body === mine),
    PATIENCE
  );
  const devices = async () =>
    ((await me.get('/devices')).devices ?? []).map((d) => d.device_id).sort();
  const devicesBefore = await devices();
  await server.stop();

  const old = await marker();
  assert.equal(old.keyed, true);
  assert.equal(old.scheme, undefined, 'the earlier server kept its data under scheme 0');
  assert.ok((await plainStores()).length > 0, 'its stores were plain files');

  // This version, on the same data with the same key.
  await server.start({ binary, web });
  const upgraded = await marker();
  assert.equal(upgraded.scheme, 1);
  assert.equal(upgraded.from_scheme_0, true);
  assert.notEqual(upgraded.converting, true);
  assert.deepEqual(await plainStores(), [], 'every store is encrypted whole');

  await page.goto(`${base}/#/home/`);
  // The tab still has the earlier web client until it is loaded again.
  await page.reload();
  await row.getByText(name, { exact: true }).click(PATIENCE);
  await page.getByText(before).waitFor(PATIENCE);
  await page.getByText(mine).waitFor(PATIENCE);
  assert.ok(!(await page.locator('input[name="usernameInput"]').isVisible()), 'still signed in');
  const after = `After the upgrade ${stamp}`;
  await friend.send(roomId, after);
  await page.getByText(after).waitFor(PATIENCE);
  const sent = `Sent through this server ${stamp}`;
  await say(page, sent);
  await eventually(
    async () => (await friend.latest(roomId)).some((event) => event.content?.body === sent),
    PATIENCE
  );
  assert.deepEqual(await devices(), devicesBefore, 'no new device');

  // And once more, as upgraded data.
  await server.stop();
  await server.start({ binary, web });
  await page.goto(`${base}/#/home/`);
  await row.getByText(name, { exact: true }).click(PATIENCE);
  await page.getByText(sent).waitFor(PATIENCE);
  assert.deepEqual(await devices(), devicesBefore, 'no new device');
  await context.close();
};

try {
  await run();
  assert.deepEqual(errors, []);
  console.log('server upgrade suite: ok');
} catch (error) {
  console.error(server.tail());
  throw error;
} finally {
  await browser.close();
  await server.remove();
}
