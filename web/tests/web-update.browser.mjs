// Serve build A, publish B to the same origin with the deployment's actual
// merge logic, and use the still-open A tab. Needs two Matrix test accounts
// and a homeserver with MatrixRTC. Starts its own static server and builds.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { serveDist } from './support/dist-server.mjs';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';

const { mergeAssets, verifyAssets } = await import(
  new URL('../../scripts/web-asset-history.mjs', import.meta.url).href
);

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  throw new Error('Set DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS');
}

const port = Number(process.env.WEB_UPDATE_TEST_PORT ?? 8109);
const base = `http://127.0.0.1:${port}`;
const PATIENCE = { timeout: 45_000 };
const versions = ['2.0.0-alpha.1', '2.0.0-alpha.2'];
const negativeControl = process.env.WEB_UPDATE_NO_RETENTION === '1';

const root = await mkdtemp(join(tmpdir(), 'dirac-web-update-'));
const a = join(root, 'a');
const b = join(root, 'b');
const rawB = join(root, 'b-without-retention');
const serving = join(root, 'live');
const next = join(root, 'next');
const buildFixture = fileURLToPath(new URL('./support/web-update-build.mjs', import.meta.url));
/** @type {Awaited<ReturnType<typeof serveDist>> | undefined} */
let stop;
/** @type {import('playwright-core').Browser | undefined} */
let browser;
/** @type {Awaited<ReturnType<typeof startRtcProxy>> | undefined} */
let proxy;

async function showBuild(dir) {
  await symlink(dir, next);
  await rename(next, serving);
}

const prepare = (page) =>
  page.addLocatorHandler(page.getByTestId('verify-later'), async (button) => {
    await button.click();
  });

const signIn = async (target, account) => {
  await target.locator('input[name="usernameInput"]').fill(account.user, PATIENCE);
  await target.locator('input[name="passwordInput"]').fill(account.password);
  await target.getByRole('button', { name: 'Login', exact: true }).click();
};

const snapshot = (page) => page.evaluate(() => /** @type {any} */ (window).diracUpdateProbe);
const waitForUpdate = (page, reloadRequired, assetsAvailable = true) =>
  eventually(async () => {
    const current = await snapshot(page);
    return (
      current?.version === versions[1] &&
      current.assetsAvailable === assetsAvailable &&
      current.reloadRequired === reloadRequired
    );
  }, PATIENCE);

try {
  for (const [dir, version] of [
    [a, versions[0]],
    [b, versions[1]],
  ]) {
    execFileSync(process.execPath, [buildFixture, dir, version], { stdio: 'inherit' });
  }
  await cp(b, rawB, { recursive: true });
  const aFiles = await readdir(join(a, 'assets'));
  const bFiles = new Set(await readdir(join(b, 'assets')));
  const lazyA = aFiles.find((file) => /^ReactPrism-.*\.js$/.test(file));
  assert.ok(lazyA && !bFiles.has(lazyA), 'A and B must have different highlighter chunks');

  await showBuild(a);
  stop = await serveDist(serving, port);
  await mergeAssets({ dir: a, origin: base, target: 'staging' });
  const plan = await mergeAssets({ dir: b, origin: base, target: 'staging' });

  const [me, second] = await Promise.all(
    accounts.slice(0, 2).map((account) => device(homeserver, account))
  );
  if (focus) proxy = await startRtcProxy({ homeserver, focus, port: 0 });
  if (!negativeControl && !focus) {
    assert.ok((await me.callTransports()).length > 0, 'The test homeserver must offer MatrixRTC');
  }
  const appHomeserver = proxy ? `http://127.0.0.1:${proxy.port}` : homeserver;
  const room = await me.createRoom({ name: 'Harbor Log', preset: 'public_chat' });
  const otherRoom = await second.createRoom({ name: 'Railway Journal', preset: 'public_chat' });
  await me.send(room, 'A lantern at the harbor');

  browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  await context.route(`${base}/config.json`, (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [appHomeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );

  const page = await context.newPage();
  const requests = new Set();
  page.on('request', (request) => requests.add(new URL(request.url()).pathname));
  await prepare(page);
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(appHomeserver)}/`);
  await signIn(page, accounts[0]);
  const roomRow = page.locator(`[data-room-id="${room}"]`).first();
  await roomRow.waitFor(PATIENCE);

  const peer = await context.newPage();
  await prepare(peer);
  await peer.goto(base);
  await peer.getByTestId('home-tab').waitFor(PATIENCE);
  await page.waitForFunction(() => /** @type {any} */ (window).diracUpdateProbe === null);
  await peer.waitForFunction(() => /** @type {any} */ (window).diracUpdateProbe === null);
  assert.ok(!requests.has(`/assets/${lazyA}`), 'the highlighter was loaded before the deployment');

  await showBuild(negativeControl ? rawB : b);
  if (!negativeControl) await verifyAssets(base, plan, 0);
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  // The old tab requests actual code from A for the first time, after the swap.
  const source = 'const lantern = 1;';
  await me.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: source,
    format: 'org.matrix.custom.html',
    formatted_body: `<pre><code class="language-javascript">${source}</code></pre>`,
  });
  const chunk = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/assets/${lazyA}`
  );
  await roomRow.click();
  const lazyResponse = await chunk;
  assert.match(
    lazyResponse.headers()['content-type'],
    /javascript/,
    'the old lazy chunk must still be served'
  );
  await page.waitForFunction(
    (version) => /** @type {any} */ (window).diracLoadedHighlighter === version,
    versions[0]
  );

  await waitForUpdate(page, false);
  await waitForUpdate(peer, false);

  await page.getByTestId('account-tab').click();
  const settings = page.getByText('24-Hour Time Format', { exact: true });
  await settings.waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden', ...PATIENCE });
  await page.getByTestId('home-message-search').click();
  const query = page.locator('input[name="searchInput"]');
  await query.fill('lantern');
  await eventually(async () => {
    await query.press('Enter');
    return page
      .getByTestId('search-result')
      .first()
      .waitFor({ timeout: 3000 })
      .then(
        () => true,
        () => false
      );
  }, PATIENCE);
  await page.getByTestId('home-tab').click();
  await roomRow.click();
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await page.locator('[data-emoji-type="emoji"]').first().waitFor(PATIENCE);
  await page.keyboard.press('Escape');

  // Load the real Element Call frame and one of its bundled scripts.
  const [callScript] = await Promise.all([
    page.waitForResponse(
      (response) =>
        /\/public\/element-call\/assets\/.*\.js$/.test(new URL(response.url()).pathname),
      PATIENCE
    ),
    page.getByTestId('room-call').click(PATIENCE),
  ]);
  const call = page.locator('iframe[title="Call Embed"]');
  await call.waitFor({ state: 'attached', ...PATIENCE });
  assert.ok(callScript.ok());
  await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
  await call.waitFor({ state: 'detached', ...PATIENCE });

  await page.getByTestId('add-account-tab').click();
  await signIn(page.getByTestId('add-account'), accounts[1]);
  await page.locator(`[data-room-id="${otherRoom}"]`).first().waitFor(PATIENCE);
  assert.equal((await snapshot(page))?.reloadRequired, false);

  // Expire the original files while the peer has yet to load Prism. Even
  // if the fallback can render the code as plain text, the broken import
  // must mark both tabs as requiring a reload.
  await showBuild(rawB);
  await peer.locator(`[data-room-id="${room}"]`).first().click(PATIENCE);
  await waitForUpdate(peer, true, false);
  await waitForUpdate(page, true, false);

  await showBuild(b);
  const fresh = await context.newPage();
  await prepare(fresh);
  await fresh.goto(base);
  await fresh.waitForFunction(() => /** @type {any} */ (window).diracUpdateProbe === null);
  await fresh.getByTestId('home-tab').waitFor(PATIENCE);
  // The new build took the backend over; the older tabs moved to it and go
  // on: nothing they show is replaced, and what they do reaches it. The
  // first tab shows the second account by now, the peer the first.
  const sendFrom = async (tab, roomId, body, device) => {
    await tab.bringToFront();
    await tab.locator(`[data-room-id="${roomId}"]`).first().click(PATIENCE);
    await tab.locator('[data-editable-name="RoomInput"]').click();
    await tab.keyboard.type(body);
    await tab.keyboard.press('Enter');
    await eventually(
      async () => (await device.latest(roomId)).some((event) => event.content?.body === body),
      PATIENCE
    );
    await tab.getByTestId('timeline').getByText(body).waitFor(PATIENCE);
    assert.equal(await tab.getByTestId('backend-load-error').count(), 0);
    assert.equal(await tab.getByTestId('backend-frozen-notice').count(), 0);
  };
  await sendFrom(page, otherRoom, 'A buoy after the handoff', second);
  await sendFrom(peer, room, 'A rope after the handoff', me);

  // A fresh tab with no cached copy also records a failed backend WASM fetch.
  const wasm = [...bFiles].find((file) => /^dirac_host_web_bg-.*\.wasm$/.test(file));
  assert.ok(wasm, 'the web build contains the backend WASM');
  await rm(join(rawB, 'assets', wasm));
  await showBuild(rawB);
  const brokenContext = await browser.newContext();
  const broken = await brokenContext.newPage();
  await broken.goto(base);
  await broken.waitForFunction(
    () => /** @type {any} */ (window).diracUpdateProbe?.reloadRequired === true,
    undefined,
    PATIENCE
  );
  await brokenContext.close();
  console.log(
    'web update: lazy chunk, Settings, search, emoji board, call, second account, older tabs going on after the backend handoff, and failed WASM'
  );
} finally {
  await browser?.close();
  proxy?.close();
  await stop?.();
  await rm(root, { recursive: true, force: true });
}
