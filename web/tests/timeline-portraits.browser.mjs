// A sender's timeline portrait follows their profile picture in an open room,
// on the first visit to another room, and after reloading the open room.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
/** @type {[number, number, number]} */
const ORIGINAL = [214, 48, 49];
/** @type {[number, number, number]} */
const UPDATED = [46, 160, 67];
const ACTIVE_ROOM = 'Trail notes';
const LATER_ROOM = 'Trail plans';
const ACTIVE_MESSAGE = 'The trail was clear this morning';
const LATER_MESSAGE = 'Meet at the trailhead at noon';

/** @param {import('playwright-core').Locator} image */
const portraitPixel = (image) =>
  image.evaluateAll(([element]) => {
    const avatar = /** @type {HTMLImageElement | undefined} */ (element);
    if (!avatar?.complete || !avatar.naturalWidth) return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Cannot read the portrait pixels');
    context.drawImage(avatar, 0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
  });

/** @param {import('playwright-core').Page} page */
const run = async (page) => {
  const viewer = await device(homeserver, accounts[0]);
  const sender = await device(homeserver, accounts[1]);
  await sender.setAvatar(await sender.upload(png(64, ORIGINAL)));

  const active = await viewer.createRoom({ name: ACTIVE_ROOM, preset: 'public_chat' });
  const later = await viewer.createRoom({ name: LATER_ROOM, preset: 'public_chat' });
  await sender.join(active);
  await sender.join(later);
  await sender.send(active, ACTIVE_MESSAGE);
  await sender.send(later, LATER_MESSAGE);

  await goOnUnverified(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) =>
    timeline.locator('[data-item-id]').filter({ has: page.getByText(text, { exact: true }) });
  const portrait = (text) =>
    message(text).locator(`button[data-user-id="${sender.userId}"] img[data-image-loaded="true"]`);
  const open = async (room, text) => {
    await page.getByRole('link', { name: room, exact: true }).click();
    await message(text).waitFor(PATIENCE);
  };
  const pictureIs = (pixel, expected) => pixel?.every((channel, i) => channel === expected[i]);
  const observePicture = async (text, expected) => {
    let lastPixel;
    try {
      await eventually(async () => {
        lastPixel = await portraitPixel(portrait(text));
        return pictureIs(lastPixel, expected);
      }, PATIENCE);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'the condition never held') throw error;
    }
    return lastPixel ?? null;
  };

  await open(ACTIVE_ROOM, ACTIVE_MESSAGE);
  assert.deepEqual(await observePicture(ACTIVE_MESSAGE, ORIGINAL), ORIGINAL, 'original portrait');
  await page.reload();
  await message(ACTIVE_MESSAGE).waitFor(PATIENCE);
  assert.deepEqual(
    await observePicture(ACTIVE_MESSAGE, ORIGINAL),
    ORIGINAL,
    'portrait before update'
  );

  const newAvatar = await sender.upload(png(64, UPDATED));
  await sender.setAvatar(newAvatar);
  const whileOpen = await observePicture(ACTIVE_MESSAGE, UPDATED);

  await open(LATER_ROOM, LATER_MESSAGE);
  const openedAfterUpdate = await observePicture(LATER_MESSAGE, UPDATED);

  await open(ACTIVE_ROOM, ACTIVE_MESSAGE);
  await page.reload();
  await message(ACTIVE_MESSAGE).waitFor(PATIENCE);
  const reloaded = await observePicture(ACTIVE_MESSAGE, UPDATED);

  const actual = { whileOpen, openedAfterUpdate, reloaded };
  console.log(JSON.stringify({ browser: browserName, timelinePortraits: actual }));
  assert.deepEqual(actual, { whileOpen: UPDATED, openedAfterUpdate: UPDATED, reloaded: UPDATED });
};

try {
  const context = await browser.newContext();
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
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await run(page);
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('Page errors', errors);
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  await context.close();
} finally {
  await browser.close();
}
