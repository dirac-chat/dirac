// What Android refuses a call in the app: the camera, the microphone or both as a call starts
// with both on, and each only later. The device that is not refused is sent, which is measured at
// a second person's; the refused one shows as off, the notice by the buttons says why, and Android
// asks once for each press, never by itself again.
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed and started with fresh
// data on the device adb sees (ANDROID_SERIAL picks one), two accounts, a JWT service
// (DIRAC_TEST_RTC_FOCUS) with LiveKit's ports (CALL_TEST_LIVEKIT_PORTS, default 17880,17881) and
// the web client at CALL_TEST_WEB_URL for the second person. CALL_TEST_PROXY_PORT: a free port.
// ANDROID_TEST_SCREENSHOTS names a directory for captures.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { _android as android } from 'playwright-core';
import { allowCalls, device, goOnUnverified } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { scrubber } from './support/scrub.mjs';
import {
  CAMERA,
  MICROPHONE,
  answerAndroid,
  asksNow,
  callFrame,
  declineSettings,
  offerHomeserver,
  openRoom,
  secondPerson,
  signIn,
  startsWith,
} from './support/androidCall.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const webUrl = process.env.CALL_TEST_WEB_URL;
if (!homeserver || accounts.length < 2 || !focus || !webUrl) {
  console.error(
    'android-call-devices: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, DIRAC_TEST_RTC_FOCUS and CALL_TEST_WEB_URL are needed'
  );
  process.exit(1);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 90_000 };
const { scrub, learn } = scrubber(homeserver);
learn(focus);

const [me, friend] = await Promise.all(
  accounts.slice(0, 2).map((account) => device(homeserver, account))
);
const room = await me.createRoom({
  name: 'Corner',
  preset: 'private_chat',
  invite: [friend.userId],
});
await allowCalls(me, room);
await friend.join(room);
const proxy = await startRtcProxy({
  homeserver,
  focus,
  frontJwt: true,
  port: Number(process.env.CALL_TEST_PROXY_PORT ?? 0),
});
const through = `http://127.0.0.1:${proxy.port}`;

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
const shell = async (command) => (await phone.shell(command)).toString();
const ports = [
  proxy.port,
  new URL(focus).port,
  ...(process.env.CALL_TEST_LIVEKIT_PORTS ?? '17880,17881').split(','),
];
ports.forEach((port) =>
  execFileSync('adb', ['-s', phone.serial(), 'reverse', `tcp:${port}`, `tcp:${port}`])
);
const capture = async (name) => {
  if (shots) writeFileSync(`${shots}/${name}.png`, await phone.screenshot());
};

/** @type {Awaited<ReturnType<typeof secondPerson>>} */
let other;
/** @type {import('playwright-core').Page} */
let page;
/** The app's page, after a start of the app; its own questions are answered. */
const attach = async () => {
  page = await (await phone.webView({ pkg })).page();
  await goOnUnverified(page);
  await page.addLocatorHandler(
    page.getByText('When should pictures and videos load automatically?'),
    async () => {
      await page.getByRole('button', { name: 'Always', exact: true }).click();
    }
  );
};

/** Android forgets what was answered, though not what is allowed: it asks again. */
const askAgain = async () => {
  // eslint-disable-next-line no-restricted-syntax
  for (const permission of [MICROPHONE, CAMERA]) {
    // eslint-disable-next-line no-await-in-loop
    await shell(`pm clear-permission-flags ${pkg} ${permission} user-set user-fixed`);
  }
};
/** Takes allowed permissions back, which ends the app, and starts it again. */
const takeBack = async (...permissions) => {
  // eslint-disable-next-line no-restricted-syntax
  for (const permission of permissions) {
    // eslint-disable-next-line no-await-in-loop
    await shell(`pm revoke ${pkg} ${permission}`);
  }
  await askAgain();
  await shell(`am force-stop ${pkg}`);
  await shell(`am start -n ${pkg}/.MainActivity`);
  await attach();
  await openRoom(page, room);
};

const start = async (answers) => {
  await page.getByTestId('room-call').click(PATIENCE);
  await answerAndroid(shell, answers);
  await page.locator('button[aria-label$="Microphone"]').first().waitFor(PATIENCE);
};
const press = (label) => page.locator(`button[aria-label="${label}"]`).first().click(PATIENCE);
const notice = () => page.getByTestId('refused-devices');
const tells = async (text) => {
  if (text) await notice().getByText(text).waitFor({ timeout: 20_000 });
  else await notice().waitFor({ state: 'detached', timeout: 20_000 });
};
const end = async () => {
  await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
  await page.locator('iframe[title="Call Embed"]').waitFor({ state: 'detached', ...PATIENCE });
};

/** What the app's buttons show, what Element Call's do, and what the second person gets in 3 s. */
const now = async () => {
  const got = await other.receivedIn(3_000);
  const shows = (label) => page.locator(`button[aria-label="${label}"]`).count();
  const own = (id) =>
    callFrame(page)?.evaluate(
      (one) =>
        document.querySelector(`[data-testid="${one}"]`)?.getAttribute('aria-checked') === 'true',
      id
    );
  return {
    shown: {
      audio: (await shows('Mute Microphone')) > 0,
      video: (await shows('Turn Off Camera')) > 0,
    },
    element: { audio: await own('incall_mute'), video: await own('incall_videomute') },
    // Measured: a live microphone in a silent room, as an emulator's is, sends five packets a
    // second, and one that is off none.
    sent: { audio: got.packets > 5, video: got.frames > 0 },
  };
};
const is = async (audio, video, what) => {
  const wanted = { audio, video };
  const all = { shown: wanted, element: wanted, sent: wanted };
  const deadline = Date.now() + 45_000;
  let seen;
  do {
    // eslint-disable-next-line no-await-in-loop
    seen = await now();
  } while (JSON.stringify(seen) !== JSON.stringify(all) && Date.now() < deadline);
  assert.deepEqual(seen, all, what);
  assert.deepEqual(await now(), all, `${what}, and stays so`);
  assert.equal(await asksNow(shell), false, `${what}: Android asks again by itself`);
};

const run = async () => {
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
  await attach();
  await offerHomeserver(page, through);
  await signIn(page, through, accounts[0], room);
  await page.getByTestId('room-call').waitFor(PATIENCE);
  await startsWith(page, me.userId, true, true);
  await page.reload();
  other = await secondPerson({
    webUrl,
    homeserver: through,
    account: accounts[1],
    userId: friend.userId,
    room,
  });
  await other.join();

  await start({ audio: 'refuse', video: 'refuse' });
  await is(false, false, 'both refused');
  await tells('Microphone and camera blocked.');
  await capture('call-both-refused');
  await askAgain();
  await press('Unmute Microphone');
  await answerAndroid(shell, { audio: 'allow' });
  await is(true, false, 'the microphone allowed after all');
  await tells('Camera blocked.');
  console.log('ok  both refused, then the microphone allowed');
  await end();

  await askAgain();
  await start({ video: 'refuse' });
  await is(true, false, 'the camera refused: the microphone is sent');
  await tells('Camera blocked.');
  await capture('call-camera-refused');
  await askAgain();
  await press('Turn On Camera');
  await answerAndroid(shell, { video: 'refuse' });
  await is(true, false, 'the camera refused later');
  await askAgain();
  await press('Turn On Camera');
  await answerAndroid(shell, { video: 'allow' });
  await is(true, true, 'the camera allowed after all');
  await tells(undefined);
  console.log('ok  the camera refused at the start, again later, then allowed');
  await end();

  await takeBack(MICROPHONE);
  await start({ audio: 'refuse' });
  await is(false, true, 'the microphone refused: the camera is sent');
  await tells('Microphone blocked.');
  await capture('call-microphone-refused');
  await askAgain();
  await press('Unmute Microphone');
  await answerAndroid(shell, { audio: 'refuse' });
  await is(false, true, 'the microphone refused later');
  await askAgain();
  await press('Unmute Microphone');
  await answerAndroid(shell, { audio: 'allow' });
  await is(true, true, 'the microphone allowed after all');
  await tells(undefined);
  console.log('ok  the microphone refused at the start, again later, then allowed');
  await end();

  // Android's question closed without an answer, then the microphone refused for good: Android
  // asks nothing any more, the app offers its settings, and does so again in the next call.
  await takeBack(MICROPHONE);
  await start({ audio: 'back' });
  await is(false, true, "Android's question closed: the camera is sent");
  await tells('Microphone blocked.');
  await press('Unmute Microphone');
  await answerAndroid(shell, { audio: 'refuse' });
  await is(false, true, 'the microphone refused once');
  await press('Unmute Microphone');
  await answerAndroid(shell, { audio: 'refuse' });
  await declineSettings(shell);
  await is(false, true, 'the microphone refused for good');
  await end();
  await page.getByTestId('room-call').click(PATIENCE);
  await declineSettings(shell);
  await is(false, true, 'the next call');
  await tells('Microphone blocked.');
  console.log('ok  the question closed, then the microphone refused for good');
  await end();

  // The first two attempts fail before they connect: those that follow by themselves do not ask.
  await askAgain();
  await takeBack(CAMERA);
  await shell(`pm grant ${pkg} ${MICROPHONE}`);
  const attempts = [];
  page.on('console', (message) => {
    const failed = /Call attempt (\d) of \d failed/.exec(message.text());
    if (failed) attempts.push(failed[1]);
  });
  // Each attempt asks twice: at /get_token, then as older services are asked (legacy-jwt.js).
  proxy.refuseTokens(4);
  await start({ video: 'refuse' });
  await is(true, false, 'the camera refused in a start that takes three attempts');
  assert.deepEqual(attempts, ['1', '2']);
  await tells('Camera blocked.');
  await press('Turn On Camera');
  await answerAndroid(shell, { video: 'refuse' });
  await declineSettings(shell);
  await is(true, false, 'the camera refused for good');
  await tells('Camera blocked.');
  console.log('ok  attempts that follow by themselves do not ask; the camera refused for good');
  await end();
};

try {
  await run();
  console.log('android-call-devices: ok');
} catch (error) {
  await capture('failure').catch(() => undefined);
  console.error(scrub(String(error?.stack ?? error)));
  process.exitCode = 1;
} finally {
  ports.forEach((port) => {
    try {
      execFileSync('adb', ['-s', phone.serial(), 'reverse', '--remove', `tcp:${port}`]);
    } catch {
      // The device went away: nothing to remove.
    }
  });
  await Promise.race([
    Promise.all([phone.close(), other?.close()]).catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, 10_000).unref();
    }),
  ]);
  proxy.close();
}
process.exit(process.exitCode ?? 0);
