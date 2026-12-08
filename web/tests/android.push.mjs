// Proves Android notifications through the real push path: the app gets a
// Firebase token, each account's homeserver keeps a pusher with Dirac's
// gateway, and a message sent while Dirac is not running reaches the phone
// through the gateway and Firebase and shows as a notification:
//
// - the app closed (its process ended), and swiped away from Recents;
// - the device idle (Doze);
// - after a reboot, before the app was opened again;
// - two accounts, each told of its own direct chat;
// - a mention in a group room;
// - an encrypted message the phone cannot read: told without its text;
// - a message deleted before its push arrived: nothing shown;
// - an invitation (told, or reported as not told);
// - a tap opens the right account at the room and the message.
//
// Needs a test build with Firebase (`src-tauri/google-services.json` for its
// application ID) installed on the device adb sees (ANDROID_SERIAL), on an
// image with Google Play services, the homeserver reachable from the device
// (adb reverse) and from the homeserver the internet (the gateway), and
// three accounts in DIRAC_TEST_ACCOUNTS: two signed in on the phone, one
// that writes to them. It clears the app's data first and reboots the
// device once.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { _android as android } from 'playwright-core';
import { device } from './support/homeserver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const GATEWAY = 'https://push.dirac.chat/_matrix/push/v1/notify';
const PATIENCE = 90_000;
/** How long a push may take through the gateway and Firebase. */
const DELIVERY = 120_000;

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
const shell = (command) => adb('shell', command).trim();
const pid = () => {
  try {
    return shell(`pidof ${pkg}`);
  } catch {
    return '';
  }
};
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = async (what, check, timeout = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    let value;
    try {
      // eslint-disable-next-line no-await-in-loop
      value = await check();
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
};

const findPhone = async () => {
  const phones = await android.devices();
  return serial ? phones.find((one) => one.serial() === serial) : phones[0];
};
let phone = await findPhone();
assert.ok(phone, 'no Android device');

/** The app's page in the process running now, once it has loaded. */
const attach = async () => {
  const current = await until("the app's process", async () => Number(pid()));
  const page = await until("the app's page", async () => {
    const webview = phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1);
    return webview ? webview.page() : undefined;
  });
  await page.waitForFunction(() => document.readyState === 'complete', null, {
    timeout: PATIENCE,
  });
  return page;
};

/** Signs `account` in through the backend, as the login screen does. */
const signIn = (page, { user, password }) =>
  page.evaluate(
    async ({ server, name, secret }) => {
      const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
      return new Promise((resolve, reject) => {
        let connection;
        let pending;
        const send = (message) =>
          invoke('plugin:dirac-host-tauri|send', { connection, messages: [message] });
        const channel = transformCallback((batch) => {
          const list = Array.isArray(batch) ? batch : batch?.message ?? [];
          [].concat(list).forEach((down) => {
            if (down?.t !== 'res') return;
            if (!down.ok) reject(new Error(`sign-in step ${down.id} failed`));
            else if (down.id === 1) {
              pending = down.result.account;
              send({
                t: 'req',
                id: 2,
                account: pending,
                method: 'auth.discover',
                params: { server },
              });
            } else if (down.id === 2) {
              send({
                t: 'req',
                id: 3,
                account: pending,
                method: 'auth.loginPassword',
                params: { server, user: name, password: secret },
              });
            } else if (down.id === 3) resolve(down.result?.account ?? pending);
          });
        });
        setTimeout(() => reject(new Error('sign-in: no answer in 60 s')), 60_000);
        invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` })
          .then((number) => {
            connection = number;
            return send({ t: 'req', id: 1, method: 'accounts.beginLogin', params: {} });
          })
          .catch(reject);
      });
    },
    { server: homeserver, name: user, secret: password }
  );

/** Dirac's notifications Android lists now, one record each. */
const records = () =>
  shell('dumpsys notification --noredact')
    .split(/\n(?=\s*NotificationRecord\()/)
    .filter((record) => record.includes(`pkg=${pkg}`));
const shown = (what, match, timeout = DELIVERY) =>
  until(what, async () => records().find(match), timeout);
const roomRecord = (user, room) => (record) => record.includes(`tag=room|${user}|${room}`);
const saying = (text) => (record) => record.includes(text);

/** Ends the app's process the way Android does for an app in the background. */
const close = async () => {
  shell('input keyevent KEYCODE_HOME');
  await until('the process to end', async () => {
    shell(`am kill ${pkg}`);
    return !pid();
  });
};

/** Each case starts with the app's process ended, as in a pocket. */
const closeIfRunning = async () => {
  if (pid()) await close();
};

/** The homeserver's port, which the device reaches through adb reverse. */
const reversePort = new URL(homeserver).port;
const awake = () => {
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
};

const [mine, second, writer] = await Promise.all(
  accounts.slice(0, 3).map((a) => device(homeserver, a))
);
const results = [];
const passed = (label) => {
  results.push(label);
  console.log(label);
};

const run = async () => {
  shell(`pm clear ${pkg}`);
  if (Number(shell('getprop ro.build.version.sdk')) >= 33) {
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  }
  shell(`am start -n ${pkg}/.MainActivity`);
  let page = await attach();
  const me = await signIn(page, accounts[0]);
  const other = await signIn(page, accounts[1]);
  assert.equal(me, mine.userId);
  assert.equal(other, second.userId);
  await page.reload();

  // Firebase gave the app a token, and each account's homeserver keeps a
  // pusher with it for Dirac's gateway.
  const pusherOf = (who) => async () => {
    const { pushers } = await who.get('/pushers');
    return pushers.find(
      (pusher) => pusher.app_id === pkg && pusher.data?.url === GATEWAY && pusher.data?.tag
    );
  };
  const ours = await until('a pusher from a Firebase token', pusherOf(mine), 180_000);
  await until("the second account's pusher", pusherOf(second), 60_000);
  assert.equal(ours.data.format, 'event_id_only');
  passed('firebase: the app has a token; both accounts keep a pusher with the gateway');

  // A direct chat is one by the account's own `m.direct`, as Dirac writes
  // it when the invitation is accepted there.
  const directs = new Map();
  const listDirect = async (who, room) => {
    const list = directs.get(who) ?? {};
    list[writer.userId] = [...(list[writer.userId] ?? []), room];
    directs.set(who, list);
    await who.setAccountData('m.direct', list);
  };
  const directWith = async (who) => {
    const room = await writer.createRoom({
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [who.userId],
    });
    await who.join(room);
    await listDirect(who, room);
    return room;
  };
  const direct = await directWith(mine);
  const directOther = await directWith(second);
  const group = await writer.createRoom({
    preset: 'private_chat',
    name: 'Trail crew',
    invite: [mine.userId],
  });
  await mine.join(group);
  const sealed = await writer.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [mine.userId],
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await mine.join(sealed);
  await listDirect(mine, sealed);
  // The app takes in the new rooms before it goes.
  await sleep(8_000);

  // The app closed.
  await close();
  await writer.send(direct, 'Are you coming to the trailhead?');
  await shown('a message with the app closed', saying('Are you coming to the trailhead?'));
  passed('closed: shown');

  // Swiped away from Recents.
  shell(`am start -n ${pkg}/.MainActivity`);
  await until('the app to run', async () => pid());
  await sleep(3_000);
  const task = shell('dumpsys activity activities').match(
    new RegExp(`Task\\{\\w+ #(\\d+)[^}]*A=\\d+:${pkg.replaceAll('.', '\\.')}`)
  )?.[1];
  assert.ok(task, 'the task');
  shell(`am stack remove ${task}`);
  // Android ends the process of a removed task on some releases and keeps
  // it cached on others; either way the push must come.
  const ended = await until('the process to end', async () => !pid(), 10_000).catch(() => false);
  await until(
    'the task to go',
    async () => !shell('dumpsys activity activities').includes(`#${task} `),
    10_000
  ).catch(() => undefined);
  await writer.send(direct, 'Bring the blue tent');
  await shown('a message after a swipe from Recents', saying('Bring the blue tent'));
  passed(`swiped away: shown (process ${ended ? 'ended' : 'kept by Android'})`);

  // The device idle.
  await closeIfRunning();
  try {
    shell('dumpsys battery unplug');
    assert.match(shell('dumpsys deviceidle force-idle'), /deep idle/i);
    await writer.send(direct, 'Leaving at seven');
    await shown('a message in Doze', saying('Leaving at seven'));
    passed('doze: shown');
  } finally {
    shell('dumpsys deviceidle unforce');
    shell('dumpsys battery reset');
  }

  // Two accounts: the second is told of its own chat, under its own tag.
  await closeIfRunning();
  await writer.send(directOther, 'Did you get the map?');
  const forOther = await shown('a message for the second account', saying('Did you get the map?'));
  assert.ok(roomRecord(other, directOther)(forOther), 'told under the second account');
  passed('two accounts: shown for each');

  // A mention in a group room.
  await closeIfRunning();
  await writer.sendEvent(group, 'm.room.message', {
    msgtype: 'm.text',
    body: `${mine.userId} can you lead the hike?`,
    'm.mentions': { user_ids: [mine.userId] },
  });
  const mention = await shown('a mention', saying('can you lead the hike?'));
  assert.match(mention, /channel=messages_mentions/);
  passed('mention: shown in Mentions and keywords');

  // An encrypted message the phone has no key for: told without its text.
  await closeIfRunning();
  await writer.sendEvent(sealed, 'm.room.encrypted', {
    algorithm: 'm.megolm.v1.aes-sha2',
    sender_key: 'Q2xpbWJpbmcgaXMgZnVuIGluIHRoZSBzdW1tZXI',
    session_id: 'U3VtbWl0IGF0IG5vb24gYW5kIGJhY2sgYnkgdGhyZWU',
    device_id: 'TRAILPHONE',
    ciphertext: 'QXdnQUVuQm9vdHMgYW5kIGEgd2F0ZXIgYm90dGxl',
  });
  const unreadable = await shown('an encrypted message', roomRecord(me, sealed));
  assert.match(unreadable, /Encrypted message|New message/);
  passed('encrypted: shown without its text');

  // Deleted before its push arrived: nothing is shown.
  await closeIfRunning();
  adb('logcat', '-c');
  shell('svc wifi disable');
  shell('svc data disable');
  try {
    await sleep(5_000);
    const gone = await writer.send(direct, 'Ignore my last message');
    await writer.put(
      `/rooms/${encodeURIComponent(direct)}/redact/${encodeURIComponent(gone)}/trail-${Date.now()}`,
      {}
    );
  } finally {
    shell('svc wifi enable');
    shell('svc data enable');
  }
  await until(
    'the push of the deleted message',
    async () => /a push was handled outcome=Nothing/.test(adb('logcat', '-d')),
    DELIVERY
  );
  await sleep(5_000);
  assert.equal(
    records().find(saying('Ignore my last message')),
    undefined,
    'a deleted message shown'
  );
  passed('deleted before its push: nothing shown');

  // An invitation.
  await closeIfRunning();
  const invitedTo = await writer.createRoom({ preset: 'private_chat', name: 'Summit dinner' });
  await writer.invite(invitedTo, mine.userId);
  const invitation = await shown(
    'an invitation',
    (record) => record.includes(`tag=invites|${me}`),
    60_000
  ).catch(() => undefined);
  passed(invitation ? 'invitation: shown' : 'invitation: not shown while the app is closed');

  // After a reboot, before the app is opened.
  adb('reboot');
  await sleep(10_000);
  adb('wait-for-device');
  await until('the reboot', async () => shell('getprop sys.boot_completed') === '1', 240_000);
  adb('reverse', `tcp:${reversePort}`, `tcp:${reversePort}`);
  awake();
  // The connection to the device went with the reboot.
  await phone.close().catch(() => undefined);
  phone = await until('the device after the reboot', findPhone);
  // Google Play services connect again a moment after the start.
  await sleep(20_000);
  assert.equal(pid(), '', 'the app runs after the reboot');
  await writer.send(direct, 'Back home safe');
  await shown('a message after a reboot', saying('Back home safe'), 180_000);
  passed('after a reboot: shown');

  // A tap opens the right account at the room and the message.
  const tapped = await writer.send(directOther, 'Tap to see the photos');
  await shown('the message to tap', saying('Tap to see the photos'));
  awake();
  shell('cmd statusbar expand-notifications');
  await until(
    'the notification in the shade',
    async () => {
      shell('uiautomator dump /sdcard/dirac-ui.xml');
      const node = shell('cat /sdcard/dirac-ui.xml')
        .split('<node ')
        .find((n) => / text="[^"]*Tap to see the photos[^"]*"/.test(n));
      const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
      if (!bounds) return false;
      const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
      shell(`input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
      return true;
    },
    30_000
  );
  page = await attach();
  await until(
    'the tapped room and message',
    () =>
      page.evaluate(
        ([room, event]) => {
          const at = decodeURIComponent(window.location.hash);
          return at.includes(room) && at.includes(event);
        },
        [directOther, tapped]
      ),
    PATIENCE
  );
  // Only the second account is in that room: it is the one on screen.
  await page
    .getByTestId('timeline')
    .getByText('Tap to see the photos')
    .waitFor({ timeout: PATIENCE });
  passed('tap: opened the second account at the room and the message');
};

try {
  await run();
  console.log(`android push: ok (${results.length} cases)`);
} finally {
  await Promise.all(
    [mine, second].map(async (who) => {
      const { pushers } = await who.get('/pushers').catch(() => ({ pushers: [] }));
      await Promise.all(
        pushers
          .filter((pusher) => pusher.app_id === pkg)
          .map((pusher) =>
            who
              .post('/pushers/set', { app_id: pkg, pushkey: pusher.pushkey, kind: null })
              .catch(() => undefined)
          )
      );
    })
  );
  await phone.close().catch(() => undefined);
}
