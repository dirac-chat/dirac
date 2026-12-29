// A call in the Android app that goes on while the app is not on the screen: with the screen off
// and with another app in front, measured at a second person's and on the phone; its notification
// (mute, back to the call, Hang Up), where its sound goes, how soon a phone call silences it, and
// that nothing of it is left once it is over, however it ended.
//
// It needs what `android-call-devices` needs, and Playwright's driver for Android (`npx playwright
// install android`). CALL_TEST_AWAY_MS is how long each of the two stays
// away (default two minutes); CALL_TEST_ONLY runs the parts whose name has that text, or one
// of several with | between them.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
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
  letGo,
  offerHomeserver,
  openRoom,
  phoneCallsNoted,
  received,
  recording,
  secondPerson,
  shellCall,
  signIn,
  startsWith,
  toneForMicrophone,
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
  frontJwt: true,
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
  await page.addInitScript(toneForMicrophone);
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

/** The user presses the button of `room`'s call, in which nobody is. */
const press = async (room) => {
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
};
/** Both in the call of `room`, whether or not anything is sent. */
const enter = async (room) => {
  await press(room);
  await page.locator('button[aria-label$="Microphone"]').first().waitFor(PATIENCE);
  await person.join(room);
};
const begin = async (room = direct) => {
  await enter(room);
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
    'a phone call',
    async () => {
      if (!phone.serial().startsWith('emulator-')) {
        console.log('    left out: only an emulator can pretend one');
        return;
      }
      const gsm = (what, number = '5551234') =>
        execFileSync('adb', ['-s', phone.serial(), 'emu', 'gsm', what, number]);
      const silent = async (what) => {
        const { packets, frames } = await person.receivedIn(3_000);
        assert.deepEqual({ packets, frames }, { packets: 0, frames: 0 }, what);
      };
      const microphone = (label) =>
        page.locator(`button[aria-label="${label} Microphone"]`).first();
      const notice = page.getByTestId('held-call').first();
      // The next attempt comes three seconds after the second.
      const failsTwice = async () => {
        const second = page.waitForEvent('console', {
          predicate: (message) => message.text().startsWith('Call attempt 2 of 3 failed'),
          ...PATIENCE,
        });
        // Each attempt asks twice: at /get_token, then as older services are asked.
        proxy.refuseTokens(4);
        await press(direct);
        await second;
      };
      /** Takes the phone call: from when on nothing of the user is sent, and the notice says so. */
      const accept = async (what) => {
        const asked = Date.now();
        const there = await page.evaluate(() => {
          const own = /** @type {any} */ (window);
          own.__noticed = undefined;
          const look = new MutationObserver(() => {
            if (!document.querySelector('[data-testid="held-call"]')) return;
            own.__noticed = Date.now();
            look.disconnect();
          });
          look.observe(document.body, { childList: true, subtree: true });
          return Date.now();
        });
        const ahead = there - (asked + Date.now()) / 2;
        const last = await person.follow();
        const from = Date.now();
        gsm('accept');
        await notice.waitFor(PATIENCE);
        await pause(3_000);
        const { sound, picture } = await last();
        const off = await letGo(page);
        // Until then nobody can know of it: Android itself takes most of a second on some emulators.
        const switched = (await phoneCallsNoted(shell)).find((at) => at > from + ahead) - ahead;
        assert.ok(switched < from + 5_000, 'Android notes when the phone call has the sound');
        const noticed = await page.evaluate(() => /** @type {any} */ (window).__noticed);
        const after = (at) => (at ? Math.round(at - from) : 'none');
        const told =
          `${what}: after the phone call was taken, Android switched ${after(switched)} ms, ` +
          `last sound ${after(sound)}, last picture ` +
          `${after(picture)}, devices off ${after(off && off - ahead)}, notice ` +
          `${after(noticed - ahead)} (load ${Math.round(loadavg()[0])})`;
        console.log(`    ${told}`);
        assert.ok((off && off - ahead) - switched <= 1_000, told);
        // Nor may anything of the call hold up Android's own switch, or go out for long after it.
        assert.ok(Math.max(sound, picture, off && off - ahead) - from <= 2_500, told);
        assert.ok(off <= noticed, `the notice came too early. ${told}`);
        return { sound, picture };
      };
      const holds = async (what) => {
        gsm('call');
        await pause(3_000);
        const last = await accept(what);
        await eventually(async () => (await person.receivedIn(3_000)).packets === 0, PATIENCE);
        return last;
      };
      await begin();
      await microphone('Mute').waitFor(PATIENCE);
      try {
        gsm('call');
        await bothWaysFor(10_000, 'the phone rings');
        assert.equal(await notice.count(), 0, 'a phone that rings holds nothing');
        gsm('cancel');
        const spoken = await holds('the microphone');
        assert.ok(spoken.sound > 0, 'the tone was heard until then');
        assert.match(await notice.innerText(), /It resumes automatically/);
        assert.equal(await page.getByRole('button', { name: 'Resume', exact: true }).count(), 0);
        await eventually(async () => (await callOf()).notification.text === 'Call on hold', {
          timeout: 5_000,
        });
        assert.ok(await microphone('Unmute').isDisabled(), 'nothing can be switched');
        const output = page.getByTestId('call-output');
        if ((await output.count()) > 0) assert.ok(await output.isDisabled(), 'nor the output');
        // Another one that rings, also while the first is on hold, is not the end of it.
        gsm('hold');
        await pause(2_000);
        await silent('the phone call is on hold');
        gsm('call', '5555678');
        await pause(3_000);
        console.log(`    another one rings: ${(await audio()).mode}`);
        await silent('another one rings');
        assert.equal(await notice.count(), 1);
        gsm('cancel', '5555678');
        await pause(2_000);
        await silent('the other one is over');
        await capture('call-held');
        gsm('cancel');
        await notice.waitFor({ state: 'detached', timeout: 15_000 });
        await eventually(async () => heard(await person.receivedIn(3_000), 3), PATIENCE);
        assert.equal((await callOf()).notification.text, 'Ongoing call');
        await bothWaysFor(10_000, 'after the phone call');
        // Who was muted stays muted.
        await microphone('Mute').click();
        await microphone('Unmute').waitFor(PATIENCE);
        await holds('a muted microphone');
        gsm('cancel');
        await notice.waitFor({ state: 'detached', timeout: 15_000 });
        await pause(3_000);
        assert.equal((await person.receivedIn(3_000)).packets, 0, 'muted still');
        assert.ok(await microphone('Unmute').isEnabled());
        // The camera comes back as well, and off the screen.
        await microphone('Unmute').click();
        await page.locator('button[aria-label="Turn On Camera"]').first().click(PATIENCE);
        await eventually(async () => (await person.receivedIn(2_000)).frames > 0, PATIENCE);
        await shell('input keyevent KEYCODE_HOME');
        const seen = await holds('with the camera, off the screen');
        assert.ok(
          seen.sound > 0 && seen.picture > 0,
          'the tone and the picture were there until then'
        );
        await silent('the camera is held');
        gsm('cancel');
        await notice.waitFor({ state: 'detached', timeout: 15_000 });
        await eventually(async () => {
          const got = await person.receivedIn(3_000);
          return heard(got, 3) && got.frames > 0;
        }, PATIENCE);
        await toFront();
        await page.getByRole('button', { name: 'End', exact: true }).first().click();
        await over();
        // One that starts during a phone call is held from the start.
        gsm('call');
        await pause(3_000);
        gsm('accept');
        await eventually(
          async () => (await shell('dumpsys telephony.registry')).includes('mCallState=2'),
          PATIENCE
        );
        await enter(direct);
        await notice.waitFor(PATIENCE);
        await pause(3_000);
        await silent('started during a phone call');
        assert.equal(await letGo(page), 0, 'no device came on during the phone call');
        gsm('cancel');
        await notice.waitFor({ state: 'detached', timeout: 15_000 });
        await eventually(async () => heard(await person.receivedIn(3_000), 3), PATIENCE);
        // Between two attempts to connect there is no frame that could be told.
        gsm('call');
        await failsTwice();
        gsm('accept');
        await person.join(direct);
        await notice.waitFor(PATIENCE);
        await microphone('Unmute').waitFor(PATIENCE);
        await pause(3_000);
        await silent('a phone call taken between two attempts');
        assert.equal(await letGo(page), 0, 'nor after one taken between two attempts');
        gsm('cancel');
        await notice.waitFor({ state: 'detached', timeout: 15_000 });
        await eventually(async () => heard(await person.receivedIn(3_000), 3), PATIENCE);
        gsm('call');
        await pause(3_000);
        gsm('accept');
        await failsTwice();
        gsm('cancel');
        await person.join(direct);
        await microphone('Mute').waitFor(PATIENCE);
        await eventually(async () => heard(await person.receivedIn(3_000), 3), PATIENCE);
        assert.equal(await notice.count(), 0, 'a phone call over between two attempts');
      } finally {
        gsm('cancel');
      }
      await page.getByRole('button', { name: 'End', exact: true }).first().click();
      await over();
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
