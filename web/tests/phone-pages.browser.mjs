// Verifying and recovering on a phone: every step is a full page that keeps
// clear of the system bars, not a dialog over the app. The harness
// (`crypto-dialogs.harness.tsx`) plays the backend.
//
// - the page covers the window, its header is under the status bar and its
//   last button above the navigation bar, in a tall window, a small one and
//   in what an open keyboard leaves;
// - the step's main button is in view without scrolling, also above the
//   keyboard with the field in use;
// - Back closes the page, and a page that takes the place of another stays
//   open while the other's history entry is given back;
// - where there is room the same steps stay dialogs, and those too keep
//   clear of the insets.
//
// Needs no homeserver.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base =
  process.env.CRYPTO_DIALOGS_TEST_URL ?? process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8099';
const browserName =
  process.env.CRYPTO_DIALOGS_TEST_BROWSER ?? process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);
const PATIENCE = { timeout: 15_000 };

const INSETS = { top: 44, right: 0, bottom: 24, left: 0 };
const TALL = { width: 390, height: 844 };
const SMALL = { width: 360, height: 640 };
const KEYBOARD = { width: 390, height: 470 };
const SMALL_KEYBOARD = { width: 360, height: 400 };

const shown = (fields) => ({
  incoming: false,
  otherUserId: '@me:example.org',
  otherDeviceId: 'OTHERDEVICE',
  otherDeviceName: 'Dirac Web (Firefox on Linux)',
  phase: 'requested',
  canScan: false,
  cancelledHere: false,
  keysMismatched: false,
  deviceVerified: false,
  crossed: false,
  flowId: 'flow',
  ...fields,
});
const emojis = ['Dog', 'Cat', 'Lion', 'Horse', 'Unicorn', 'Pig', 'Elephant'].map((description) => ({
  symbol: '🐶',
  description,
}));

const context = await browser.newContext();
const errors = [];
const pages = [];
const open = async (view, viewport, { phone = true, insets = INSETS } = {}) => {
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  pages.push(page);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/crypto-dialogs.html?view=${view}${phone ? '&phone' : ''}`);
  await page.waitForFunction(() => window.cryptoDialogs !== undefined);
  await page.evaluate((sides) => {
    Object.entries(sides).forEach(([side, size]) => {
      // As the body sets the bottom one again for itself.
      document.documentElement.style.setProperty(`--safe-area-${side}`, `${size}px`);
      document.body.style.setProperty(`--safe-area-${side}`, `${size}px`);
    });
  }, insets);
  return page;
};
const session = (page, change) =>
  page.evaluate((value) => window.cryptoDialogs.session(value), change);
const show = (page, fields) =>
  page.evaluate((value) => window.cryptoDialogs.show(value), shown(fields));

/** A page of the phone: all of the window, what it shows within the insets. */
const assertPage = async (page, name, button, insets = INSETS) => {
  const dialog = page.getByRole('dialog');
  await dialog.waitFor(PATIENCE);
  assert.equal(await dialog.count(), 1, `${name}: one page`);
  // Once it has come in.
  await dialog.evaluate((node) =>
    Promise.all(node.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
  );
  const { width, height } = page.viewportSize();
  const frame = await dialog.boundingBox();
  assert.deepEqual(
    [frame.x, frame.y, frame.width, frame.height].map(Math.round),
    [0, 0, width, height],
    `${name}: covers the window`
  );
  const within = async (locator, what) => {
    const box = await locator.boundingBox();
    assert.ok(box, `${name}: ${what} is there`);
    assert.ok(box.y >= insets.top, `${name}: ${what} is under the status bar (${box.y})`);
    assert.ok(
      box.y + box.height <= height - insets.bottom,
      `${name}: ${what} is above the navigation bar (${box.y + box.height} of ${height})`
    );
    assert.ok(box.x >= insets.left, `${name}: ${what} is clear of the left`);
    assert.ok(box.x + box.width <= width - insets.right, `${name}: ${what} is clear of the right`);
  };
  await within(dialog.getByRole('heading').first(), 'the title');
  await within(dialog.getByRole('button', { name: 'Close' }).first(), 'the way back');
  await within(dialog.getByRole('button', { name: button, exact: true }), button);
  const overflow = await dialog.evaluate((node) =>
    [node, ...node.querySelectorAll('*')].some(
      (child) =>
        child.scrollWidth > child.clientWidth + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(child).overflowX)
    )
  );
  assert.equal(overflow, false, `${name}: nothing scrolls sideways`);
};

try {
  // --- Every step, in each window.
  const steps = [
    ['request', { incoming: true }, 'Accept'],
    ['waiting', {}, 'Cancel'],
    ['emoji', { incoming: true, phase: 'compare', emojis }, 'They Match'],
    ['scanned', { incoming: true, phase: 'compare', scanned: 'ours' }, 'Yes'],
    ['result', { incoming: true, phase: 'done' }, 'Done'],
  ];
  await [TALL, SMALL].reduce(async (before, viewport) => {
    await before;
    const page = await open('verification', viewport);
    await show(page, { incoming: true });
    await steps.reduce(async (earlier, [name, fields, button]) => {
      await earlier;
      await show(page, fields);
      await page.getByRole('button', { name: button, exact: true }).waitFor(PATIENCE);
      await assertPage(page, `${name} at ${viewport.width}x${viewport.height}`, button);
    }, Promise.resolve());
  }, Promise.resolve());

  // A phone on its side, with the cutout at the left.
  const side = { top: 0, right: 48, bottom: 0, left: 48 };
  const turned = await open('verification', { width: 740, height: 360 }, { insets: side });
  await show(turned, { incoming: true });
  await assertPage(turned, 'request on its side', 'Accept', side);

  // --- The recovery key: the button that sends it, above the keyboard.
  {
    const page = await open('verify-with-recovery', TALL);
    await session(page, { verified: false });
    await page.getByRole('dialog').waitFor(PATIENCE);
    // The keyboard is not opened by the page itself.
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'DIV');
    for (const viewport of [TALL, SMALL, KEYBOARD, SMALL_KEYBOARD]) {
      // eslint-disable-next-line no-await-in-loop
      await page.setViewportSize(viewport);
      // eslint-disable-next-line no-await-in-loop
      await page.getByLabel('Recovery Key or Passphrase').or(page.locator('input')).first().focus();
      // eslint-disable-next-line no-await-in-loop
      await assertPage(page, `recovery key at ${viewport.width}x${viewport.height}`, 'Verify');
      // eslint-disable-next-line no-await-in-loop
      const field = await page.locator('input').first().boundingBox();
      assert.ok(field.y >= INSETS.top && field.y + field.height <= viewport.height);
    }
    // --- Back closes the page.
    await page.evaluate(() => window.history.back());
    await page.getByText('The dialog is closed.').waitFor(PATIENCE);
    await page.close();
  }
  const setup = await open('set-up-recovery', KEYBOARD);
  await session(setup, { recovery: 'disabled' });
  await setup.locator('input').first().focus();
  await assertPage(setup, 'set up recovery', 'Continue');
  await setup.close();

  // --- A page that takes the place of another stays.
  const signIn = await open('sign-in', TALL);
  await signIn.getByTestId('identity-damaged').waitFor(PATIENCE);
  await session(signIn, { verified: false, identityDamaged: false });
  await signIn.getByRole('heading', { name: 'Verify This Device' }).waitFor(PATIENCE);
  await signIn.waitForTimeout(150);
  await assertPage(signIn, 'sign-in', 'Verify');
  // It has an entry of its own: Back closes it and goes no further.
  await signIn.evaluate(() => window.history.back());
  await signIn.getByRole('dialog').waitFor({ state: 'detached', ...PATIENCE });
  assert.match(signIn.url(), /view=sign-in/);
  await signIn.close();

  // A dialog that swaps one page for another in a single step.
  const keys = await open('message-keys', TALL);
  await session(keys, { recovery: 'incomplete' });
  await keys.evaluate(() =>
    window.cryptoDialogs.backup({ restoreFailed: true, restoreError: 'Cut.' })
  );
  await keys.getByRole('button', { name: 'Enter Recovery Key' }).click(PATIENCE);
  await keys.locator('input').first().waitFor(PATIENCE);
  await keys.waitForTimeout(150);
  assert.equal(await keys.getByRole('dialog').count(), 1);
  assert.equal(await keys.locator('input').count(), 1);
  await keys.evaluate(() => window.history.back());
  await keys.getByText('The dialog is closed.').waitFor(PATIENCE);
  await keys.close();

  // --- A title is on two lines at most, but for large text, which shows all of it.
  const titled = await open('message-keys', SMALL);
  await session(titled, { recovery: 'incomplete' });
  const title = titled.getByRole('heading').first();
  await title.waitFor(PATIENCE);
  const cut = () =>
    title.evaluate((heading) => {
      const { bottom } = heading.getBoundingClientRect();
      const head = heading.closest('header').getBoundingClientRect();
      return [heading.scrollHeight > heading.clientHeight + 2, bottom <= head.bottom];
    });
  await title.evaluate((heading) =>
    heading.replaceChildren('Finish setting up the recovery of the messages on this new device')
  );
  await titled.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  assert.deepEqual(await cut(), [true, true], 'two lines');
  await titled.evaluate(() => document.documentElement.classList.add('large-text'));
  assert.deepEqual(await cut(), [false, true], 'all of a title in large text');
  await titled.close();

  // --- With room for it, a dialog, clear of the insets as well.
  const wide = await open('verify-with-recovery', { width: 1000, height: 420 }, { phone: false });
  await session(wide, { verified: false });
  const dialog = wide.getByTestId('recovery-dialog');
  await dialog.waitFor(PATIENCE);
  const box = await dialog.boundingBox();
  assert.ok(box.width < 700, `a dialog is ${box.width} wide`);
  assert.ok(box.y >= INSETS.top, `a dialog starts at ${box.y}`);

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browserName, phonePages: true }));
} catch (error) {
  const shownText = await Promise.all(
    pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => '(closed)'))
  );
  console.error(JSON.stringify({ shown: shownText, errors }, null, 2));
  throw error;
} finally {
  await browser.close();
}
