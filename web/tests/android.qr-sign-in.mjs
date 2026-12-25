// Signs in with a QR code on the Android app, with the phone's own camera:
//
// - the phone is the new device: it scans the code a browser that is signed
//   in shows, shows the number to type there, and is signed in and verified
//   with the account's history, with nothing further to do;
// - the phone is the signed-in device: it scans the code a new browser shows,
//   opens the homeserver's page in the phone's browser, where the user
//   approves, and the app, in the background meanwhile, hands the keys over.
//
// The camera must show the image file ANDROID_TEST_CAMERA names, which this
// suite writes: an emulator started with `-camera-back imagefile:<file>`. The
// other devices are browsers: PW_WS (Playwright's `run-server`) and
// BACKEND_TEST_URL, the web client they open. It needs the test app
// (`chat.dirac.dev`, with WebView debugging) and Chrome on the device adb
// sees (ANDROID_SERIAL), a homeserver that offers signing in with a QR code,
// reachable under one address from both, and an account nobody has signed in
// to. It clears the app's data first. ANDROID_TEST_SCREENSHOTS names a
// directory for captures.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { _android as android, chromium } from 'playwright-core';
import { shownCode } from './support/cameraFilm.mjs';
import {
  device,
  eventually,
  keepLinkPreviewsOff,
  say,
  signInPrompt,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';
import { openDevices } from './support/messageKeys.mjs';
import { approveOn } from './support/qrSignIn.mjs';
import { offerHomeserver } from './support/androidCall.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const base = process.env.BACKEND_TEST_URL;
const camera = process.env.ANDROID_TEST_CAMERA;
if (!homeserver || accounts.length < 1 || !process.env.PW_WS || !base || !camera) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS, PW_WS, BACKEND_TEST_URL and ANDROID_TEST_CAMERA are not all set'
  );
  process.exit(0);
}
const [account] = accounts;
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 90_000 };
const SECRET = 'the spare key is under the green lantern';

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).toString();
const shell = (command) => adb('shell', command).trim();
const capture = (name) => {
  if (!shots) return;
  shell('screencap -p /sdcard/dirac-qr.png');
  adb('pull', '/sdcard/dirac-qr.png', `${shots}/${name}.png`);
};

/** Puts dark squares in front of the camera (see `cameraFilm`). */
const SIDE = 1024;
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
};
const shoot = ({ side, dark }) => {
  // The emulator gives an app that asks for an upright picture the left 590
  // pixels or so of the image: the code is in the middle of those.
  const scale = Math.floor(400 / side);
  const left = Math.floor(232 - (side * scale) / 2);
  const top = Math.floor((SIDE - side * scale) / 2);
  const row = SIDE * 3 + 1;
  const pixels = Buffer.alloc(row * SIDE, 255);
  for (let y = 0; y < SIDE; y += 1) pixels[y * row] = 0;
  dark.forEach(([x, y]) => {
    for (let line = 0; line < scale; line += 1) {
      const start = (top + y * scale + line) * row + 1 + (left + x * scale) * 3;
      pixels.fill(0, start, start + scale * 3);
    }
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIDE, 0);
  header.writeUInt32BE(SIDE, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const image = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(`${camera}.next`, image);
  renameSync(`${camera}.next`, camera);
};
shoot({ side: 1, dark: [] });

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');
const browser = await chromium.connect(process.env.PW_WS);

/** The app's page, once it has loaded. */
const attach = async () => {
  const webview = await eventually(
    () =>
      phone
        .webViews()
        .filter((view) => view.pkg() === pkg && String(view.pid()) === shell(`pidof ${pkg}`))
        .at(-1),
    PATIENCE
  );
  const page = await webview.page();
  await page.waitForFunction(
    () => window.location.href !== 'about:blank' && document.readyState === 'complete',
    null,
    PATIENCE
  );
  return page;
};

/** Taps what Android itself shows under `text`, such as its permission dialog. */
const tapSystem = async (text) =>
  eventually(() => {
    shell('uiautomator dump /sdcard/dirac-ui.xml');
    const node = shell('cat /sdcard/dirac-ui.xml')
      .split('<node ')
      .find((one) => text.test(/ text="([^"]*)"/.exec(one)?.[1] ?? ''));
    const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!bounds) return false;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    shell(`input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
    return true;
  }, PATIENCE);

const dialogOf = (page) => page.getByTestId('qr-sign-in');
const inPhase = (page, phase) =>
  page.locator(`[data-testid="qr-sign-in"][data-phase="${phase}"]`).waitFor(PATIENCE);
const codeOf = async (page) => {
  const code = dialogOf(page).getByTestId('verification-qr-code');
  await code.waitFor(PATIENCE);
  return shownCode(code);
};
const enter = async (page, digits) => {
  await page.getByTestId('qr-check-input').fill(digits);
  await dialogOf(page).getByRole('button', { name: 'Continue', exact: true }).click();
};

/** A browser of its own, at the login page. */
const newBrowser = async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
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
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  return page;
};

/** The page the app opened in the phone's browser. */
const chromePage = async () => {
  adb('forward', 'tcp:19722', 'localabstract:chrome_devtools_remote');
  const chrome = await eventually(
    () => chromium.connectOverCDP('http://127.0.0.1:19722').catch(() => undefined),
    PATIENCE
  );
  const page = await eventually(
    () =>
      chrome
        .contexts()
        .flatMap((context) => context.pages())
        .find((one) => one.url().startsWith(homeserver)),
    PATIENCE
  );
  return { page, leave: () => chrome.close() };
};

const run = async () => {
  shell(
    `echo 'chrome --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line`
  );
  shell('am set-debug-app --persistent com.android.chrome');
  shell('pm clear com.android.chrome');
  shell(`pm clear ${pkg}`);
  shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);

  // A browser with the account's keys, and an encrypted room.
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
    await waitForLinkPreviewsOff(page, PATIENCE);
  };
  const reads = async (page, text) => {
    await openVault(page);
    await page.getByTestId('timeline').getByText(text).waitFor(PATIENCE);
  };
  const old = await newBrowser();
  await old.locator('input[name="usernameInput"]').fill(account.user);
  await old.locator('input[name="passwordInput"]').fill(account.password);
  await old.getByRole('button', { name: 'Sign In', exact: true }).click();
  await old.locator('[data-testid="recovery-tab"][data-need="setup"]').click(PATIENCE);
  const setup = old.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await openVault(old);
  await say(old, SECRET);
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);

  // The phone is the new device, and films the browser's code.
  shell(`am start -n ${pkg}/.MainActivity`);
  const app = await attach();
  // A build for tests may offer only its own homeservers, and then the app scans no code.
  await offerHomeserver(app, homeserver, { allowCustomHomeservers: true });
  await keepLinkPreviewsOff(app);
  await app.evaluate((server) => {
    window.location.hash = `#/login/${encodeURIComponent(server)}/`;
  }, homeserver);
  await openDevices(old, PATIENCE);
  await old.getByRole('button', { name: 'Link a new device', exact: true }).click(PATIENCE);
  shoot(await codeOf(old));
  await app.getByTestId('qr-login').click(PATIENCE);
  await tapSystem(/^While using the app$/i);
  // The camera opened, if only for a moment: the code is there already.
  await inPhase(app, 'showCheckCode');
  capture('check-code');
  await enter(old, await app.getByTestId('qr-check-code').innerText());
  await inPhase(old, 'approve');
  await inPhase(app, 'approve');
  capture('approve');
  const userCode = await app.getByTestId('qr-user-code').innerText();
  const [popup] = await Promise.all([
    old.waitForEvent('popup', PATIENCE),
    old.getByTestId('qr-approve').click(),
  ]);
  await approveOn(popup, account, userCode, PATIENCE);
  await inPhase(old, 'done');
  await dialogOf(app).waitFor({ state: 'detached', ...PATIENCE });
  await app.locator(`[data-room-id="${vault}"]`).waitFor(PATIENCE);
  assert.equal(await signInPrompt(app).count(), 0, 'nothing more to verify');
  // What a fresh install asks once, over the rooms.
  const media = app.getByRole('button', { name: 'Always', exact: true });
  await media.click({ timeout: 10_000 }).catch(() => undefined);
  await reads(app, SECRET);
  capture('signed-in');
  console.log('the phone scanned the code of a signed-in device, and is signed in and verified');

  // The phone is the signed-in device, and films a new browser's code.
  shoot({ side: 1, dark: [] });
  await app.getByRole('button', { name: 'Back' }).first().click(PATIENCE);
  await openDevices(app, PATIENCE);
  await app.getByRole('button', { name: 'Link a new device', exact: true }).click(PATIENCE);
  await dialogOf(app).locator('video').waitFor(PATIENCE);
  capture('scan');
  const fresh = await newBrowser();
  await fresh.getByTestId('qr-login').click(PATIENCE);
  shoot(await codeOf(fresh));
  // The camera took in the blank: it is opened anew on the code.
  await dialogOf(app).getByTestId('qr-other-way').click(PATIENCE);
  await dialogOf(app).getByRole('button', { name: 'Scan a Code Instead' }).click(PATIENCE);
  await inPhase(app, 'showCheckCode');
  await enter(fresh, await app.getByTestId('qr-check-code').innerText());
  await inPhase(app, 'approve');
  await inPhase(fresh, 'approve');
  capture('open-the-page');
  await app.getByTestId('qr-approve').click(PATIENCE);
  const { page: approval, leave } = await chromePage();
  // The user reads the page: the app is in the background all the while.
  await approval.waitForTimeout(5_000);
  capture('homeserver-page');
  await approveOn(approval, account, await fresh.getByTestId('qr-user-code').innerText(), PATIENCE);
  await leave();
  shell(`am start -n ${pkg}/.MainActivity`);
  await inPhase(app, 'done');
  capture('done');
  await app.getByTestId('qr-done').click(PATIENCE);
  await dialogOf(fresh).waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await signInPrompt(fresh).count(), 0, 'nothing more to verify');
  await reads(fresh, SECRET);
  console.log('the phone scanned the code of a new device, which is signed in and verified');
};

try {
  await run();
  console.log(JSON.stringify({ android: true, newDevice: true, signedInDevice: true }));
} catch (error) {
  capture('failure');
  throw error;
} finally {
  await browser.close();
  await phone.close();
}
process.exit(0);
