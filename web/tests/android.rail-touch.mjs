// Reorders the rail of the Android app by touch, with the touches Android
// itself makes (`input`), so what the WebView does with a long press (its own
// menu, text selection, a drag of the element) is in the run too:
// - a tap opens a space, and a quick swipe moves nothing;
// - a long press lifts a space, felt as one vibration (the webview's own), a
//   drag puts it above another, and the order is saved in the account data;
// - a long press let go without moving opens the space's menu;
// - the account's picture held long opens no drawer while the finger is
//   down (the webview's own long press), and the finger then carries it;
//   let go where it was, it opens its drawer.
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed
// and started with fresh data on the device adb sees (ANDROID_SERIAL picks
// one), the homeserver reachable from it (`adb reverse`) and one account.
// ANDROID_TEST_SCREENSHOTS names a directory for captures of the lifted and
// dropping states.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and a DIRAC_TEST_ACCOUNTS entry are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 90_000 };
const SPACES = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir'];

const me = await device(homeserver, accounts[0]);
const spaces = {};
for (const name of SPACES) {
  spaces[name] = await me.createRoom({ name, creation_content: { type: 'm.space' } });
}
await me.setAccountData('in.cinny.spaces', { sidebar: SPACES.map((name) => spaces[name]) });
const nameOf = new Map(Object.entries(spaces).map(([name, id]) => [id, name]));

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
// Asked once after sign-in otherwise, in a dialog over the page.
await phone.shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
const page = await (await phone.webView({ pkg })).page();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));

const shell = async (command) => (await phone.shell(command)).toString();
const capture = async (name) => {
  if (!shots) return;
  writeFileSync(`${shots}/${name}.png`, await phone.screenshot());
};

const run = async () => {
  await goOnUnverified(page);
  await page.addLocatorHandler(
    page.getByText('When should pictures and videos load automatically?'),
    async () => {
      await page.getByRole('button', { name: 'Always', exact: true }).click();
    }
  );
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(homeserver)}/`);
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    homeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  const group = page.locator(`[data-testid="account-group"][data-account="${me.userId}"]`);
  const space = (name) => group.locator(`button[data-id="${spaces[name]}"]`);
  const named = async () =>
    (
      await group
        .locator('button[data-id]')
        .evaluateAll((buttons) => buttons.map((button) => button.dataset.id))
    )
      .map((id) => nameOf.get(id))
      .filter((name) => name !== undefined);
  await eventually(async () => (await named()).length === SPACES.length, PATIENCE);
  assert.deepEqual(await named(), SPACES);
  console.log('signed in: rail', (await named()).join(' '));

  // Where a point of the page is on the screen: Android's own touch at the
  // middle of the screen, seen by the page, gives the offset.
  const [width, height] = (await shell('wm size'))
    .match(/(\d+)x(\d+)\s*$/m)
    .slice(1)
    .map(Number);
  await page.evaluate(() => {
    window.addEventListener(
      'pointerdown',
      (event) => {
        /** @type {any} */ (window).touchProbe = { x: event.clientX, y: event.clientY };
      },
      { capture: true, once: true }
    );
  });
  const probe = [Math.round(width / 2), Math.round(height / 2)];
  await shell(`input motionevent DOWN ${probe[0]} ${probe[1]}`);
  await shell(`input motionevent CANCEL ${probe[0]} ${probe[1]}`);
  const seen = await page.waitForFunction(
    () => /** @type {any} */ (window).touchProbe,
    null,
    PATIENCE
  );
  const { x: seenX, y: seenY } = await seen.jsonValue();
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  const offset = [probe[0] - seenX * ratio, probe[1] - seenY * ratio];
  /**
   * The screen point of a page point.
   * @param {[number, number]} point
   * @returns {[number, number]}
   */
  const onScreen = ([x, y]) => [
    Math.round(x * ratio + offset[0]),
    Math.round(y * ratio + offset[1]),
  ];
  const centerOf = async (locator) => {
    const box = await locator.boundingBox();
    assert.ok(box, 'not on screen');
    return onScreen([box.x + box.width / 2, box.y + box.height / 2]);
  };
  console.log(`screen ${width}x${height}, ratio ${ratio}, page at ${offset.join(',')}`);

  // A tap opens; a quick swipe moves nothing.
  const birch = await centerOf(space('Birch'));
  await shell(`input tap ${birch[0]} ${birch[1]}`);
  await page.waitForFunction(
    (id) => decodeURIComponent(location.href).includes(id),
    spaces.Birch,
    PATIENCE
  );
  const fir = await centerOf(space('Fir'));
  await shell(`input swipe ${fir[0]} ${fir[1]} ${fir[0]} ${fir[1] - 300} 120`);
  await sleep(800);
  assert.deepEqual(await named(), SPACES, 'a tap or a swipe moved a space');
  assert.equal(await page.locator('[data-touch-lifted]').count(), 0);
  console.log('CASE tap opens, swipe moves nothing: pass');

  // Long press, drag: Dogwood above Birch.
  await page.evaluate(() => {
    document.querySelector('[data-testid="account-group"]')?.scrollIntoView();
  });
  await sleep(300);
  const birchBox = await space('Birch').boundingBox();
  const target = onScreen([birchBox.x + birchBox.width / 2, birchBox.y + 4]);
  const from = await centerOf(space('Dogwood'));
  const vibrations = async () =>
    (await shell('dumpsys vibrator_manager')).split('\n').filter((line) => line.includes(pkg));
  const vibratedBefore = (await vibrations()).length;
  await shell(`input motionevent DOWN ${from[0]} ${from[1]}`);
  await page.locator('[data-touch-lifted]').waitFor(PATIENCE);
  await capture('android-lifted');
  const steps = 8;
  for (let i = 1; i <= steps; i += 1) {
    const x = Math.round(from[0] + ((target[0] - from[0]) * i) / steps);
    const y = Math.round(from[1] + ((target[1] - from[1]) * i) / steps);
    await shell(`input motionevent MOVE ${x} ${y}`);
  }
  await space('Birch').locator('xpath=self::*[@data-drop-above="true"]').waitFor(PATIENCE);
  await capture('android-drop');
  await shell(`input motionevent UP ${target[0]} ${target[1]}`);
  const moved = ['Alder', 'Dogwood', 'Birch', 'Cedar', 'Elm', 'Fir'];
  await eventually(async () => JSON.stringify(await named()) === JSON.stringify(moved), PATIENCE);
  await eventually(async () => {
    const content = await me.getAccountData('in.cinny.spaces');
    const saved = (content?.sidebar ?? []).map((id) => nameOf.get(id));
    return JSON.stringify(saved) === JSON.stringify(moved);
  }, PATIENCE);
  assert.equal(await page.locator('[data-touch-lifted]').count(), 0);
  console.log('CASE long press and drag moves a space and saves it: pass');
  // One buzz for the lift: the webview's long press haptic, and no second
  // one from the page.
  const felt = (await vibrations()).slice(vibratedBefore);
  console.log(`haptics: ${felt.map((line) => line.trim()).join(' | ') || 'none'}`);
  assert.equal(felt.length, 1, 'the lift was not felt as one vibration');

  // Held and let go: the space's menu.
  const held = await centerOf(space('Fir'));
  await shell(`input motionevent DOWN ${held[0]} ${held[1]}`);
  await page.locator('[data-touch-lifted]').waitFor(PATIENCE);
  await shell(`input motionevent UP ${held[0]} ${held[1]}`);
  await page.getByText('Copy Link', { exact: false }).first().waitFor(PATIENCE);
  await capture('android-menu');
  assert.deepEqual(await named(), moved);
  console.log('CASE a long press let go opens the menu: pass');

  // The account's picture, held: the drawer waits for the finger to lift,
  // and the finger carries the picture meanwhile.
  await shell('input keyevent 4');
  const drawers = () => page.locator('[data-vaul-drawer]').count();
  await eventually(async () => (await drawers()) === 0, PATIENCE);
  await page.evaluate(() => {
    document.querySelector('[data-testid="account-group"]')?.scrollIntoView();
  });
  await sleep(300);
  const picture = await centerOf(group.locator('[data-touch-reorder="accounts"]'));
  await shell(`input motionevent DOWN ${picture[0]} ${picture[1]}`);
  const lifted = page.locator('[data-touch-lifted]');
  await lifted.waitFor(PATIENCE);
  await sleep(1500);
  const drawersWhileHeld = await drawers();
  const liftedAt = await lifted.boundingBox();
  for (let i = 1; i <= 6; i += 1) {
    await shell(`input motionevent MOVE ${picture[0]} ${picture[1] + i * 40}`);
  }
  const carriedAt = await lifted.boundingBox();
  await shell(`input motionevent UP ${picture[0]} ${picture[1] + 240}`);
  await capture('android-account-held');
  assert.equal(drawersWhileHeld, 0, 'the drawer opened while the finger was down');
  assert.ok(liftedAt && carriedAt && carriedAt.y > liftedAt.y + 30, 'the picture did not follow');
  await sleep(800);
  assert.equal(await drawers(), 0, 'a carried picture opened its drawer');
  console.log('CASE a held account picture waits for the finger and follows it: pass');

  // Held and let go where it was: its drawer.
  await shell(`input motionevent DOWN ${picture[0]} ${picture[1]}`);
  await lifted.waitFor(PATIENCE);
  await sleep(1000);
  await shell(`input motionevent UP ${picture[0]} ${picture[1]}`);
  await page.getByText('Mark as Read', { exact: true }).first().waitFor(PATIENCE);
  await capture('android-account-menu');
  console.log('CASE a held account picture let go opens its drawer: pass');

  // A phone's rail has one "+" at its end, for every account, and no Add
  // Account beside it.
  await shell('input keyevent KEYCODE_BACK');
  await page.locator('[data-vaul-drawer]').waitFor({ state: 'detached', ...PATIENCE });
  assert.deepEqual(
    await page.evaluate(() => ({
      underAccounts: document.querySelectorAll(
        '[data-testid="account-group"] [data-testid="create-tab"]'
      ).length,
      all: document.querySelectorAll('[data-testid="create-tab"]').length,
      addAccount: document.querySelectorAll('[data-testid="add-account-tab"]').length,
    })),
    { underAccounts: 0, all: 1, addAccount: 0 }
  );
  console.log('CASE a phone rail has one "+" at its end: pass');
};

let failed = false;
try {
  await run();
  assert.deepEqual(errors, [], 'page errors');
  console.log('android rail-touch: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await capture('android-rail-touch-failure').catch(() => undefined);
} finally {
  await phone.close();
}
process.exit(failed ? 1 : 0);
