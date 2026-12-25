// A call in the Android app that goes on while the app is not on the screen: with the screen off
// and with another app in front, measured at a second person's and on the phone; its notification
// (mute, back to the call, Hang Up), where its sound goes, and that nothing of it is left once it
// is over, however it ended.
//
// It needs what `android-call-devices` needs, and Playwright's driver for Android (`npx playwright
// install android`). CALL_TEST_AWAY_MS is how long each of the two stays
// away (default two minutes); CALL_TEST_ONLY runs the parts whose name has that text, or one
// of several with | between them.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { _android as android } from 'playwright-core';
import { allowCalls, device, eventually, goOnUnverified } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { scrubber } from './support/scrub.mjs';
import {
  CAMERA,
  MICROPHONE,
  inShade,
  keepPeers,
  offerHomeserver,
  openRoom,
  received,
  recording,
  secondPerson,
  shellCall,
  signIn,
  startsWith,
} from './support/androidCall.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const webUrl = process.env.CALL_TEST_WEB_URL;
if (!homeserver || accounts.length < 2 || !focus || !webUrl) {
  console.error(
    'android-call-background: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, DIRAC_TEST_RTC_FOCUS and CALL_TEST_WEB_URL are needed'
  );
  process.exit(1);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const away = Number(process.env.CALL_TEST_AWAY_MS ?? 120_000);
const only = (process.env.CALL_TEST_ONLY ?? '').split('|');
const PATIENCE = { timeout: 90_000 };
const { scrub, learn } = scrubber(homeserver);
learn(focus);

const [me, friend] = await Promise.all(
  accounts.slice(0, 2).map((account) => device(homeserver, account))
);
const makeRoom = async (request) => {
  const id = await me.createRoom({
    preset: 'trusted_private_chat',
    invite: [friend.userId],
    ...request,
  });
  await allowCalls(me, id);
  await friend.join(id);
  return id;
};
const direct = await makeRoom({ is_direct: true });
const other = await makeRoom({ name: 'Elsewhere' });
await me.setAccountData('m.direct', { [friend.userId]: [direct] });
const proxy = await startRtcProxy({
  homeserver,
  focus,
  port: Number(process.env.CALL_TEST_PROXY_PORT ?? 0),
});
const through = `http://127.0.0.1:${proxy.port}`;

const phones = await androidDevices(android);
let phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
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
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** @type {Awaited<ReturnType<typeof secondPerson>>} */
let person;
/** @type {import('playwright-core').Page} */
let page;
const attach = async () => {
  // The one of the app that runs now: that of an app just ended is listed for a moment longer.
  const view = await eventually(async () => {
    const pid = (await shell(`pidof ${pkg}`)).trim();
    return phone
      .webViews()
      .filter((one) => one.pkg() === pkg && String(one.pid()) === pid)
      .at(-1);
  }, PATIENCE);
  page = await view.page();
  await page.addInitScript(keepPeers);
  await goOnUnverified(page);
  await page.addLocatorHandler(
    page.getByText('When should pictures and videos load automatically?'),
    async () => {
      await page.getByRole('button', { name: 'Always', exact: true }).click();
    }
  );
};
const toFront = () => shell(`am start -n ${pkg}/.MainActivity`);
const wake = async () => {
  await shell('input keyevent KEYCODE_WAKEUP');
  await shell('wm dismiss-keyguard');
};
const startAgain = async () => {
  await shell(`am force-stop ${pkg}`);
  await toFront();
  await attach();
  await page.reload();
};

const callOf = () => shellCall(shell, pkg);
/** Whether the call's service names just these devices, where Android says it. */
const names = ({ service }, ...devices) =>
  !!service && (!service.types || service.types.join() === devices.join());
const nothingLeft = (what) =>
  eventually(
    async () => {
      const { service, notification } = await callOf();
      return !service && !notification;
    },
    { timeout: 20_000 }
  ).catch(async () => {
    throw new Error(`${what}: ${JSON.stringify(await callOf())} is left`);
  });

const begin = async (room = direct) => {
  await person.leave();
  await toFront();
  // An app that has just started goes to its own place first.
  await eventually(async () => {
    await openRoom(page, room);
    return page
      .getByTestId('room-call')
      .waitFor({ timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
  }, PATIENCE);
  await page.getByTestId('room-call').click(PATIENCE);
  await page.locator('button[aria-label$="Microphone"]').first().waitFor(PATIENCE);
  await person.join(room);
  await eventually(async () => (await person.receivedIn(1_000)).packets > 0, PATIENCE);
  await eventually(async () => (await callOf()).service, { timeout: 20_000 });
};
const over = async () => {
  await page.locator('iframe[title="Call Embed"]').waitFor({ state: 'detached', ...PATIENCE });
};
/**
 * Whether the second person gets the phone's microphone in what came in `seconds`. An emulator's
 * hears silence, which is a few packets a second, or fifty; one that is off sends none.
 */
const heard = (got, seconds) => got.packets >= 2 * seconds;

/** Both ways for `ms`: never two seconds in a row without a packet, and sound from the other. */
const bothWaysFor = async (ms, what) => {
  const until = Date.now() + ms;
  const sent = [];
  const got = [];
  const told = () => `${what}: each second sent ${sent.join(' ')}, got ${got.join(' ')}`;
  const holds = (list) => list.every((one, at) => at === 0 || one + list[at - 1] > 0);
  let before = await received(page);
  do {
    // eslint-disable-next-line no-await-in-loop
    sent.push((await person.receivedIn(1_000)).packets);
    // eslint-disable-next-line no-await-in-loop
    const after = await received(page);
    got.push(after.packets - before.packets);
    assert.ok(holds(sent) && holds(got), told());
    if (got.length % 10 === 0) {
      // Packets of silence look the same where Android silences the microphone.
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await recording(shell, pkg), 'heard', `${what}: Android silences the phone`);
      assert.ok(after.energy > before.energy, `${what}: only silence comes in. ${told()}`);
    }
    before = after;
  } while (Date.now() < until);
  const least = (list) => Math.min(...list);
  console.log(`    ${what}: at least ${least(sent)} packets sent and ${least(got)} got a second`);
};

/** The place the sound of the call goes, as the button says it. */
const outputNow = async () =>
  /output\. (.*) selected/.exec(
    (await page.getByTestId('call-output').getAttribute('aria-label')) ?? ''
  )?.[1];
const isOutput = (name) =>
  eventually(async () => (await outputNow()) === name, { timeout: 15_000 }).catch(async () => {
    throw new Error(`the sound is on ${await outputNow()}, not on ${name}`);
  });
const audio = async () => {
  const dump = await shell('dumpsys audio');
  return {
    mode: /Actual mode = (MODE_[A-Z_]+)/.exec(dump)?.[1],
    device: /communication device[^\n]*/i.exec(dump)?.[0],
    focus: dump
      .split('\n')
      .filter((line) => line.includes(`pack: ${pkg} `) && line.includes('-- gain: '))
      .map((line) => /-- gain: (\w+)/.exec(line)?.[1]),
  };
};
/**
 * Whether the app's window keeps the screen on. A web view does so by itself for as long as a
 * debugger is attached to it: this one lets go of the phone for the look, and comes back.
 */
const screenKept = async () => {
  const id = phone.serial();
  await phone.close();
  await pause(4_000);
  const kept = execFileSync('adb', ['-s', id, 'shell', 'dumpsys window windows'], {
    maxBuffer: 1e8,
  })
    .toString()
    .split(/\n(?= *Window #\d+ )/)
    .some((one) => one.split('\n')[0].includes(`${pkg}/`) && one.includes('KEEP_SCREEN_ON'));
  phone = (await androidDevices(android)).find((one) => one.serial() === id);
  await attach();
  return kept;
};

/** @type {[string, () => Promise<void>][]} */
const parts = [
  [
    'screen off and another app in front',
    async () => {
      await begin();
      const { service, notification } = await callOf();
      assert.equal(service.foreground, true);
      assert.ok(names({ service }, 'microphone'), JSON.stringify(service));
      assert.equal(notification.channel, 'calls');
      console.log(`    ${JSON.stringify(await audio())}`);
      await shell('input keyevent KEYCODE_SLEEP');
      await bothWaysFor(away, 'screen off');
      await wake();
      await shell('am start -a android.settings.SETTINGS');
      await bothWaysFor(away, 'another app in front');
      await shell('input keyevent KEYCODE_HOME');
      await inShade(phone, async (shade) => {
        await capture('call-notification');
        await shade.press('Mute mic');
      });
      await eventually(async () => (await person.receivedIn(3_000)).packets === 0, PATIENCE);
      await inShade(phone, (shade) => shade.press('Unmute mic'));
      await eventually(async () => heard(await person.receivedIn(3_000), 3), PATIENCE);
      await openRoom(page, other);
      await inShade(phone, (shade) => shade.pressNotification());
      await page.waitForFunction(
        (id) => decodeURIComponent(window.location.hash).includes(id),
        direct,
        PATIENCE
      );
      await shell('input keyevent KEYCODE_HOME');
      await inShade(phone, (shade) => shade.press('Hang Up'));
      await nothingLeft('after Hang Up in the notification');
      await over();
    },
  ],
  [
    'where the sound goes',
    async () => {
      await begin();
      await page
        .getByTestId('call-output')
        .waitFor({ timeout: 15_000 })
        .catch(() => {
          throw new Error('no button for the output: has this device an earpiece?');
        });
      await isOutput('Earpiece');
      const during = await audio();
      console.log(`    ${JSON.stringify(during)}`);
      assert.equal(during.mode, 'MODE_IN_COMMUNICATION');
      assert.ok(during.focus.includes('GAIN_TRANSIENT'), 'other sound pauses for the call');
      await page.getByTestId('call-output').click();
      await page.getByTestId('call-outputs').waitFor();
      await capture('call-outputs');
      await page.keyboard.press('Escape');
      await page.locator('button[aria-label="Turn On Camera"]').first().click(PATIENCE);
      await isOutput('Speakerphone');
      await eventually(async () => names(await callOf(), 'microphone', 'camera'), PATIENCE);
      await page.locator('button[aria-label="Turn Off Camera"]').first().click(PATIENCE);
      await isOutput('Earpiece');
      assert.ok(names(await callOf(), 'microphone'));
      await page.getByTestId('call-output').click();
      await page.getByRole('menuitemradio', { name: 'Speakerphone' }).click();
      await isOutput('Speakerphone');
      await page.locator('button[aria-label="Mute Microphone"]').first().click();
      await page.locator('button[aria-label="Unmute Microphone"]').first().click(PATIENCE);
      await pause(3_000);
      assert.equal(await outputNow(), 'Speakerphone', 'the choice stays through a mute');
      await page.getByRole('button', { name: 'End', exact: true }).first().click();
      await over();
      await nothingLeft('after End in the app');
      await eventually(
        async () => {
          const { mode, focus: held } = await audio();
          return mode === 'MODE_NORMAL' && held.length === 0;
        },
        { timeout: 15_000 }
      ).catch(async () => {
        throw new Error(`after the call: ${JSON.stringify(await audio())}`);
      });
      await begin(other);
      await isOutput('Speakerphone');
      await page.getByRole('button', { name: 'End', exact: true }).first().click();
      await over();
    },
  ],
  [
    'the screen',
    async () => {
      assert.equal(await screenKept(), false, 'the screen may go off without a call');
      await begin();
      assert.equal(await screenKept(), true, "the screen stays on with the other's camera");
      await page.locator('button[aria-label="Turn On Camera"]').first().click(PATIENCE);
      await eventually(async () => names(await callOf(), 'microphone', 'camera'), PATIENCE);
      assert.equal(await screenKept(), true, "the screen stays on with the user's camera");
      await page.getByRole('button', { name: 'End', exact: true }).first().click();
      await over();
      assert.equal(await screenKept(), false, 'the screen may go off after a call');
    },
  ],
  [
    'notifications refused',
    async () => {
      await shell(`pm revoke ${pkg} android.permission.POST_NOTIFICATIONS`);
      try {
        await startAgain();
        await begin();
        await shell('input keyevent KEYCODE_HOME');
        await bothWaysFor(20_000, 'notifications refused');
        assert.equal((await callOf()).service?.foreground, true);
      } finally {
        await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
      }
      await toFront();
      await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
      await over();
      await nothingLeft('after a call without its notification');
    },
  ],
  [
    'the app ended',
    async () => {
      await begin();
      await page.reload();
      await nothingLeft('after the page loaded again');
      await begin();
      // Android 10 numbers the stack around a task by itself; later the two are one.
      const task = (await shell('am stack list'))
        .split(/(?=\b(?:Stack|RootTask) id=)/)
        .map((one) => one.includes(`${pkg}/`) && /^\w+ id=(\d+)/.exec(one)?.[1])
        .find(Boolean);
      assert.ok(task, 'the app has a task');
      await shell(`am stack remove ${task}`);
      await nothingLeft('after the app was swiped away');
      await startAgain();
      await begin();
      await shell('input keyevent KEYCODE_HOME');
      await shell(`am crash ${pkg}`);
      await nothingLeft('after the process ended');
      await pause(5_000);
      await nothingLeft('and some seconds later');
      await startAgain();
    },
  ],
];

const run = async () => {
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await Promise.all(
    [MICROPHONE, CAMERA].map((permission) => shell(`pm grant ${pkg} ${permission}`))
  );
  await wake();
  await attach();
  await offerHomeserver(page, through);
  await signIn(page, through, accounts[0], direct);
  await page.getByTestId('room-call').waitFor(PATIENCE);
  await startsWith(page, me.userId, true, false);
  await page.reload();
  person = await secondPerson({
    webUrl,
    homeserver: through,
    account: accounts[1],
    userId: friend.userId,
    room: direct,
  });
  await nothingLeft('before any call');
  // eslint-disable-next-line no-restricted-syntax
  for (const [name, part] of parts.filter(([one]) => only.some((text) => one.includes(text)))) {
    // eslint-disable-next-line no-await-in-loop
    await part();
    // eslint-disable-next-line no-await-in-loop
    await nothingLeft(name);
    console.log(`ok  ${name}`);
  }
};

try {
  await run();
  console.log('android-call-background: ok');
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
    Promise.all([phone.close(), person?.close()]).catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, 10_000).unref();
    }),
  ]);
  proxy.close();
}
process.exit(process.exitCode ?? 0);
