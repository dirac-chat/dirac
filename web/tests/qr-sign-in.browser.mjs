// Signs in new devices with a QR code and a device that is signed in, in the
// real app against a real homeserver that offers it, a browser per device:
// once the new device shows the code and the signed-in one films it, once
// the other way around, with the new device a phone. The user types the two
// digits, and approves on the homeserver's own page. Each new device is then
// verified without anything further, reads the encrypted history, and is
// still signed in when its access token has run out and after a reload.
// The wrong digits end the sign-in on both, which start again.
//
// DIRAC_TEST_ACCOUNTS needs an account nobody has signed in to: setting up
// its recovery is the first step. The browser under test shows the codes;
// the camera that films them is always Chromium's.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { cameraFilm, shownCode } from './support/cameraFilm.mjs';
import {
  device,
  eventually,
  keepLinkPreviewsOff,
  say,
  signInPrompt,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';
import { closeDevices, keysState, openDevices } from './support/messageKeys.mjs';
import { approveOn } from './support/qrSignIn.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const [account] = accounts;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const launch = (name, options = {}) =>
  engines[name]
    ? engines[name].launch({ headless: true, ...options })
    : chromium.launch({ channel: name, headless: true, ...options });
const browser = await launch(browserName);
const film = cameraFilm();
const camera = await launch(
  browserName === 'firefox' || browserName === 'webkit' ? 'chromium' : browserName,
  { args: film.args }
);

const PATIENCE = { timeout: 60_000 };
const SECRET = 'the spare key is under the green lantern';
/** Longer than the homeserver's access tokens last, where a suite can wait for that. */
const TOKEN_LASTS = Number(process.env.DIRAC_TEST_TOKEN_SECONDS ?? 35) * 1000;
const PHONE = { width: 390, height: 844 };

const errors = [];
const consoleLines = [];
const pages = [];

/** A browser of its own, at the login page: to the homeserver, another device. */
const newDevice = async (from, { phone = false } = {}) => {
  const context = await from.newContext({ viewport: phone ? PHONE : { width: 1280, height: 800 } });
  if (from === camera) await context.grantPermissions(['camera'], { origin: base });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: true,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  return page;
};

const signInWithPassword = async (page) => {
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
};

const dialogOf = (page) => page.getByTestId('qr-sign-in');
const inPhase = (page, phase) =>
  page.locator(`[data-testid="qr-sign-in"][data-phase="${phase}"]`).waitFor(PATIENCE);

const beginOnNew = async (page) => {
  await page.getByTestId('qr-login').click(PATIENCE);
  await dialogOf(page).waitFor(PATIENCE);
};
const beginOnOld = async (page) => {
  await openDevices(page, PATIENCE);
  await page
    .getByTestId('link-new-device')
    .getByRole('button', { name: 'Link', exact: true })
    .click(PATIENCE);
  await dialogOf(page).waitFor(PATIENCE);
};

/** `shows` shows its code, which `scans` films. */
const passCode = async (shows, scans) => {
  const code = dialogOf(shows).getByTestId('verification-qr-code');
  await code.waitFor(PATIENCE);
  film.shoot(await shownCode(code));
  // Where the page opened with a code of its own, the camera is the other way.
  const toCamera = dialogOf(scans).getByRole('button', { name: 'Scan a Code Instead' });
  if ((await toCamera.count()) > 0) await toCamera.click(PATIENCE);
  await inPhase(scans, 'showCheckCode');
  await inPhase(shows, 'enterCheckCode');
  const digits = await scans.getByTestId('qr-check-code').innerText();
  assert.match(digits, /^\d\d$/);
  return digits;
};
const enter = async (page, digits) => {
  await page.getByTestId('qr-check-input').fill(digits);
  await dialogOf(page).getByRole('button', { name: 'Continue', exact: true }).click();
};

/** The user approves the new device on the homeserver's page, opened on the old one. */
const approve = async (old, fresh) => {
  await inPhase(old, 'approve');
  await inPhase(fresh, 'approve');
  const userCode = await fresh.getByTestId('qr-user-code').innerText();
  const [page] = await Promise.all([
    old.waitForEvent('popup', PATIENCE),
    old.getByTestId('qr-approve').click(),
  ]);
  await approveOn(page, account, userCode, PATIENCE);
  await page.close();
};

const run = async () => {
  const outside = await device(homeserver, account);
  const vault = await outside.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const openVault = async (page) => {
    await page
      .locator(`[data-room-id="${vault}"]`)
      .getByText('Vault', { exact: true })
      .click(PATIENCE);
    await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
    await waitForLinkPreviewsOff(page, PATIENCE);
  };
  const reads = async (page) => {
    await openVault(page);
    await page.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
  };

  // A device with the account's keys. It is the one with the camera first.
  const old = await newDevice(camera);
  await signInWithPassword(old);
  await old.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  // Its Devices page offers nothing while it has no keys to hand over.
  await old.getByTestId('recovery-tab').click();
  const setup = old.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await openVault(old);
  await say(old, SECRET);
  await old.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);

  /** A new device is whole from its first moment, and stays. */
  const isWhole = async (page, { phone = false } = {}) => {
    await dialogOf(page).waitFor({ state: 'detached', ...PATIENCE });
    await page.locator(`[data-room-id="${vault}"]`).waitFor(PATIENCE);
    assert.equal(await signInPrompt(page).count(), 0, 'nothing more to verify');
    await reads(page);
    if (!phone) {
      assert.equal(await page.getByTestId('recovery-tab').count(), 0);
      await openDevices(page, PATIENCE);
      await eventually(async () => (await keysState(page)) === 'complete', PATIENCE);
      await closeDevices(page, PATIENCE);
    }
    // Its access token has run out by now: the next message needs another.
    await page.waitForTimeout(TOKEN_LASTS + 5_000);
    const word = `still here ${phone ? 'on the phone' : 'on the desk'}`;
    await say(page, word);
    await old.getByTestId('timeline').getByText(word).waitFor(PATIENCE);
    await page.reload();
    await page.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
    assert.equal(await page.locator('input[name="passwordInput"]').count(), 0);
  };

  // The new device shows the code. The first time the digits are wrong.
  const first = await newDevice(browser);
  await beginOnNew(first);
  await beginOnOld(old);
  const digits = await passCode(first, old);
  await enter(first, digits === '42' ? '43' : '42');
  await inPhase(first, 'failed');
  await first.getByTestId('qr-failure').getByText('not the number').waitFor(PATIENCE);
  await inPhase(old, 'failed');
  await first.getByTestId('qr-again').click();
  // The old one goes back to its camera, on a code it has not seen.
  await first.getByTestId('verification-qr-code').waitFor(PATIENCE);
  film.shoot(await shownCode(first.getByTestId('verification-qr-code')));
  await old.getByTestId('qr-again').click();
  await enter(first, await passCode(first, old));
  await approve(old, first);
  await inPhase(old, 'done');
  await old.getByTestId('qr-done').click();
  await dialogOf(old).waitFor({ state: 'detached', ...PATIENCE });
  await closeDevices(old, PATIENCE);
  await isWhole(first);
  console.log('the new device showed the code');

  // The signed-in device, in the browser under test, shows the code: it is
  // the one just made, which can hand the keys on. The new one is a phone.
  const phone = await newDevice(camera, { phone: true });
  await beginOnOld(first);
  const code = dialogOf(first).getByTestId('verification-qr-code');
  await code.waitFor(PATIENCE);
  film.shoot(await shownCode(code));
  await beginOnNew(phone);
  const { width, height } = PHONE;
  // A page of its own on a phone, once it has slid in.
  await eventually(async () => {
    const box = await dialogOf(phone).boundingBox();
    return box && [box.x, box.y, box.width - width, box.height - height].every((n) => n === 0);
  }, PATIENCE);
  await enter(first, await passCode(first, phone));
  await approve(first, phone);
  await inPhase(first, 'done');
  await first.getByTestId('qr-done').click();
  await dialogOf(first).waitFor({ state: 'detached', ...PATIENCE });
  await closeDevices(first, PATIENCE);
  await isWhole(phone, { phone: true });
  console.log('the signed-in device showed the code');

  // Nobody was asked to verify the new devices, or told of one unverified.
  const asked = await Promise.all(
    [old, first].flatMap((page) => [
      page.getByTestId('sign-in-request').count(),
      page.getByTestId('unverified-devices-tab').count(),
    ])
  );
  assert.deepEqual(asked, [0, 0, 0, 0]);
  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    const texts = await Promise.all(
      pages.map((page) =>
        page
          .evaluate(() => {
            const dialog = document.querySelector('[data-testid="qr-sign-in"]');
            return dialog instanceof HTMLElement
              ? `${dialog.dataset.phase}: ${dialog.innerText}`
              : document.body.innerText;
          })
          .catch(() => '')
      )
    );
    pages.forEach((page, index) => {
      console.error(['URL', page.url()].join(': '));
      console.error(['PAGE', texts[index].slice(0, 1200)].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, shown: true, scanned: true, lasting: true }));
} finally {
  await browser.close();
  await camera.close();
}
