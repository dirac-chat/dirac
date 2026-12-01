// Sends files through the real app and its backend's send queue, against a
// real homeserver reached through a gate that can hold or refuse uploads:
// the timeline shows a file while it goes up, cancels it, picks it up again
// after the app was closed, and a refused file holds back what follows it
// until it is deleted. Needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';
import { uploadGate } from './support/uploadGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const upstream = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!upstream || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

// The app reaches the homeserver through the gate, on the port after the web
// server's; the other side talks to the homeserver directly.
const gate = await uploadGate(upstream, Number(process.env.PORT ?? 8096) + 1);
const homeserver = gate.url;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const engine = engines[browserName] ?? chromium;
const launchOptions = engines[browserName]
  ? { headless: true }
  : { headless: true, channel: browserName };

const PATIENCE = { timeout: 60_000 };
const errors = [];
const consoleLines = [];
// One profile for the whole run, so that closing the browser and starting it
// again is closing the app and starting it again.
const profile = mkdtempSync(join(tmpdir(), 'dirac-uploads-'));

/** Starts the browser on the profile, with the gate as the only homeserver. */
const start = async () => {
  const context = await engine.launchPersistentContext(profile, launchOptions);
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
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  return { context, page };
};

const run = async (first) => {
  let { context, page } = first;
  const me = await device(upstream, accounts[0]);
  const friend = await device(upstream, accounts[1]);
  const room = await me.createRoom({ name: 'Uploads', preset: 'public_chat' });
  await friend.join(room);
  await me.send(room, 'files follow');

  const sent = async (check) =>
    (await friend.latest(room, 30)).filter(
      (event) => event.sender === me.userId && event.type === 'm.room.message' && check(event)
    );
  const withBody = (body) => sent((event) => event.content?.body === body);

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  let timeline;
  let message;
  let composer;
  const openRoom = async () => {
    timeline = page.getByTestId('timeline');
    message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
    composer = page.locator('[data-editable-name="RoomInput"]');
    await page.locator(`[data-room-id="${room}"]`).getByText('Uploads', { exact: true }).click();
    await page.getByTestId('room-title').getByText('Uploads', { exact: true }).waitFor(PATIENCE);
    await message('files follow').waitFor(PATIENCE);
  };
  await openRoom();

  /** Attaches a picture and sends it with a caption. */
  const sendPicture = async (name, caption, color) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: png(48, color) });
    await page.getByText(name).first().waitFor(PATIENCE);
    await composer.click();
    await page.keyboard.type(caption);
    await page.keyboard.press('Enter');
  };
  const uploading = (text) => message(text).locator('[data-upload-state]');

  // A file shows in the timeline at once, from the device, while its upload
  // is held; cancelling it means the homeserver never gets the message.
  gate.mode = 'hold';
  await sendPicture('held.png', 'a held picture', [200, 40, 40]);
  await uploading('a held picture').waitFor(PATIENCE);
  await eventually(() => gate.holding === 1);
  const local = message('a held picture').locator('img').first();
  await eventually(() => local.evaluate((img) => img.complete && img.naturalWidth > 0));
  await message('a held picture').getByRole('button', { name: 'Cancel upload' }).click();
  await message('a held picture').waitFor({ state: 'detached', ...PATIENCE });
  gate.drop();
  gate.mode = 'pass';

  // An upload that the closing of the app cut off goes again at the next
  // start, by itself, and the message arrives once.
  gate.mode = 'hold';
  const seenBefore = gate.seen;
  await sendPicture('resumed.png', 'after a restart', [40, 200, 40]);
  await uploading('after a restart').waitFor(PATIENCE);
  await eventually(() => gate.seen > seenBefore);
  await context.close();
  gate.drop();
  gate.mode = 'pass';
  ({ context, page } = await start());
  await page.goto(base);
  await openRoom();
  await eventually(async () => (await withBody('after a restart')).length === 1);
  await uploading('after a restart').waitFor({ state: 'detached', ...PATIENCE });
  // The cancelled one never went.
  assert.deepEqual(await withBody('a held picture'), []);

  // A file the homeserver refuses fails, and the text after it waits behind
  // it; deleting the file lets the text go.
  gate.mode = 413;
  await sendPicture('refused.png', 'too big to send', [40, 40, 200]);
  const refused = message('too big to send');
  await refused.getByText('Failed to send').waitFor(PATIENCE);
  gate.mode = 'pass';
  await composer.click();
  await page.keyboard.type('behind the file');
  await page.keyboard.press('Enter');
  await message('behind the file').waitFor(PATIENCE);
  await new Promise((resolve) => {
    setTimeout(resolve, 3000);
  });
  assert.deepEqual(await withBody('behind the file'), [], 'the text overtook the failed file');
  await refused.getByRole('button', { name: 'Delete' }).click();
  await refused.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await withBody('behind the file')).length === 1);
  assert.deepEqual(await withBody('too big to send'), []);

  return { context, page };
};

let session;
try {
  session = await start();
  const { page } = session;
  try {
    session = await run(session);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      shownWhileUploading: true,
      cancelled: true,
      resumedAfterRestart: true,
      wedgeClearedByDelete: true,
      uploadsSeen: gate.seen,
    })
  );
} finally {
  await session?.context.close().catch(() => undefined);
  gate.close();
  rmSync(profile, { recursive: true, force: true });
}
