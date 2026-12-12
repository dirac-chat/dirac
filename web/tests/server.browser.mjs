// Drives the web client as a Dirac server (backend/host-server) serves it:
// the server's own sign-in page, two tabs on the one backend, every tab
// closed while messages arrive and a tab opened again, and tabs that ride
// out a restart of the server and a dropped socket. The suite starts the
// server itself, so it needs the server's binary and a production build of
// the web client; see the README.

import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { closeTabsWhileLoading } from './support/closedTab.mjs';
import { SERVER_SECRET, diracServer, onServerSignIn } from './support/diracServer.mjs';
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
const PATIENCE = { timeout: 60_000 };

const server = await diracServer({ binary, web, port });
const { base } = server;
const startServer = server.start;
const stopServer = server.stop;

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

const onSignIn = onServerSignIn;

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
  await first.locator('input[name="secret"]').fill(SERVER_SECRET);
  await first.getByRole('button', { name: 'Sign in' }).click();
  await first.waitForURL(/#\/login\//, PATIENCE);

  // The sign-in has no time limit: the browser is asked to keep its cookie
  // for 400 days, the most browsers keep one.
  const [session] = (await context.cookies(base)).filter((c) => c.name.endsWith('dirac-server'));
  const days = (session.expires - Date.now() / 1000) / 86_400;
  assert.ok(days > 399 && days <= 400, `the cookie lasts ${days} days`);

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

  // An encrypted file the browser downloads through the server: whole when
  // its hash matches. When the hash differs, which shows only once every
  // byte came, the download fails and the browser never has the whole file:
  // the server holds the last part back until the hash matched.
  {
    const plaintext = randomBytes(3 * 1024 * 1024);
    const key = randomBytes(32);
    const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
    const cipher = createCipheriv('aes-256-ctr', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const mxc = await me.upload(ciphertext, 'application/octet-stream');
    const [mediaServer, mediaId] = mxc.slice('mxc://'.length).split('/');
    const meId = (await me.get('/account/whoami')).user_id;
    const unpadded = (bytes) => bytes.toString('base64').replace(/=+$/, '');
    const sealed = (hash) => ({
      v: 'v2',
      url: mxc,
      key: {
        kty: 'oct',
        alg: 'A256CTR',
        ext: true,
        key_ops: ['encrypt', 'decrypt'],
        k: key.toString('base64url'),
      },
      iv: unpadded(iv),
      hashes: { sha256: unpadded(hash) },
    });
    const address = (file, name) =>
      `${base}/_dirac/media/${encodeURIComponent(
        meId
      )}/encrypted/${mediaServer}/${mediaId}?${new URLSearchParams({
        file: Buffer.from(JSON.stringify(file)).toString('base64url'),
        download: name,
      })}`;
    const save = async (href) => {
      const started = first.waitForEvent('download', PATIENCE);
      await first.evaluate((link) => {
        const anchor = document.createElement('a');
        anchor.href = link;
        anchor.download = '';
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      }, href);
      const download = await started;
      const failure = await download.failure();
      return { failure, path: failure ? undefined : await download.path() };
    };
    /** What a page reading the same address gets: bytes, and how it ends. */
    const read = (href) =>
      first.evaluate(async (link) => {
        const response = await fetch(link);
        const length = Number(response.headers.get('content-length'));
        const reader = response.body.getReader();
        let bytes = 0;
        try {
          for (;;) {
            // eslint-disable-next-line no-await-in-loop
            const { done, value } = await reader.read();
            if (done) return { bytes, length, failed: false };
            bytes += value.length;
          }
        } catch {
          return { bytes, length, failed: true };
        }
      }, href);

    // The server gives the length the homeserver gives, and none when it
    // gives none: never the event's, which the sender wrote.
    const length = await me.mediaLength(mediaServer, mediaId);
    assert.ok(length === 0 || length === plaintext.length, `the homeserver's length is ${length}`);
    const right = address(sealed(createHash('sha256').update(ciphertext).digest()), 'whole.bin');
    const whole = await save(right);
    assert.equal(whole.failure, null);
    assert.ok((await readFile(whole.path)).equals(plaintext), 'the downloaded file differs');
    assert.deepEqual(await read(right), {
      bytes: plaintext.length,
      length,
      failed: false,
    });

    const wrong = address(sealed(createHash('sha256').update('other').digest()), 'damaged.bin');
    const damaged = await save(wrong);
    assert.ok(damaged.failure, 'a file whose hash differs was saved');
    const cut = await read(wrong);
    assert.ok(cut.failed, 'the damaged file read as complete');
    assert.equal(cut.length, length);
    assert.ok(cut.bytes < plaintext.length, `all ${cut.bytes} bytes of the damaged file came`);
    console.log(
      `damaged download: the browser says ${damaged.failure}; a page got ${cut.bytes} of ${plaintext.length} bytes`
    );
  }

  // A second tab is the same backend: it needs no sign-in, and what one tab
  // sends the other shows.
  const second = await tab(context, 'second');
  await openRoom(second, roomId, name);
  await openRoom(first, roomId, name);
  await say(first, 'sent from the first tab');
  await second.getByText('sent from the first tab').waitFor(PATIENCE);
  await say(second, 'and from the second');
  await first.getByText('and from the second').waitFor(PATIENCE);

  // Tabs closed while their pictures load stop nobody else's.
  await closeTabsWhileLoading({ context, address: `${base}/manifest.json`, me, other: second });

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

  // The restart kept the sign-in: no tab was sent to sign in again.
  assert.equal(new URL(again.url()).pathname, '/');

  // The socket of a tab drops while the server stays up: the tab opens
  // every stream again, and what it shows stays on screen in every frame,
  // never blank between the old stream and the new one's snapshot.
  {
    const sockets = [];
    const dropped = await tab(context, 'dropped');
    await dropped.routeWebSocket(/\/_dirac\/ws/, (ws) => {
      sockets.push({ page: ws, server: ws.connectToServer() });
    });
    await openRoom(dropped, roomId, name);
    await dropped.getByText('sent after the restart').waitFor(PATIENCE);
    const before = await dropped.evaluate(() => {
      const shown = () => ({
        rooms: [...document.querySelectorAll('[data-room-id]')].map((e) =>
          e.getAttribute('data-room-id')
        ),
        messages: [...document.querySelectorAll('[data-message-id]')].map((e) =>
          e.getAttribute('data-message-id')
        ),
      });
      /** @type {{ shownFrames: unknown[], stopSampling?: boolean }} */
      const kept = /** @type {any} */ (window);
      kept.shownFrames = [];
      const sample = () => {
        kept.shownFrames.push(shown());
        if (!kept.stopSampling) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return shown();
    });
    assert.ok(before.rooms.includes(roomId), 'the room is not listed');
    assert.ok(before.messages.length > 0, 'no message is shown');
    const opened = sockets.length;
    const { page: socket, server: upstream } = sockets[opened - 1];
    await socket.close();
    await upstream.close();
    await eventually(async () => sockets.length > opened, PATIENCE);
    // The new streams' snapshots arrive and are applied meanwhile.
    await dropped.waitForTimeout(3000);
    const frames = await dropped.evaluate(() => {
      /** @type {{ shownFrames: { rooms: string[], messages: string[] }[], stopSampling?: boolean }} */
      const kept = /** @type {any} */ (window);
      kept.stopSampling = true;
      return kept.shownFrames;
    });
    assert.ok(frames.length > 10, `only ${frames.length} frames were sampled`);
    frames.forEach((frame, index) => {
      const lost = [
        ...before.rooms.filter((id) => !frame.rooms.includes(id)),
        ...before.messages.filter((id) => !frame.messages.includes(id)),
      ];
      assert.deepEqual(lost, [], `frame ${index} of ${frames.length} lost what was shown`);
    });
    console.log(`dropped socket: ${frames.length} frames kept every row`);
    await dropped.close();
  }

  // Sign Out in the General settings ends the session of every tab of this
  // browser.
  await again.getByTestId('account-tab').click();
  await again.getByRole('button', { name: 'General', exact: true }).click(PATIENCE);
  await again.getByText('Sign Out of This Server', { exact: true }).waitFor(PATIENCE);
  await again.getByRole('button', { name: 'Sign Out', exact: true }).click();
  await again.waitForURL(onSignIn, PATIENCE);
  const signedOut = await tab(context, 'signed out');
  await signedOut.goto(`${base}/`);
  await signedOut.waitForURL(onSignIn, PATIENCE);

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
  console.error(`--- page errors\n${errors.join('\n')}`);
  console.error(`--- failed responses\n${failed.join('\n')}`);
  console.error(`--- console (last 60)\n${consoleLines.slice(-60).join('\n')}`);
  console.error(`--- server (last 40 lines)\n${server.tail()}`);
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.remove();
}
