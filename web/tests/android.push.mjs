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
// - with ANDROID_TEST_SENDER (the built `push_test_sender` example of
//   dirac-core, a client that encrypts): an encrypted message whose key the
//   phone gets with it, shown with its text; and one whose key the suite
//   holds back, told without its text and then shown with it once the key
//   came;
// - a message deleted before its push arrived: nothing shown;
// - an invitation to each account;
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
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { _android as android } from 'playwright-core';
import { device } from './support/homeserver.mjs';
import { scrubber } from './support/scrub.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const GATEWAY = 'https://push.dirac.chat/_matrix/push/v1/notify';
const senderProgram = process.env.ANDROID_TEST_SENDER;
const PATIENCE = 90_000;
/** How long a push may take through the gateway and Firebase. */
const DELIVERY = 120_000;

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // The system log runs to many megabytes.
    maxBuffer: 256 * 1024 * 1024,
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
const { scrub } = scrubber(homeserver);
/** What the phone logged of pushes since the case began, for a failure. */
const pushLog = () =>
  adb('logcat', '-d')
    .split('\n')
    .filter((line) =>
      /a push was handled|Failed to decrypt|FirebaseInstanceIdReceiver|DiracPushWakeService|notification was not/.test(
        line
      )
    )
    .slice(-15)
    .map((line) => scrub(line))
    .join('\n');
const shown = (what, match, timeout = DELIVERY) =>
  until(what, async () => records().find(match), timeout).catch((error) => {
    console.log(`what the phone did:\n${pushLog() || '(nothing)'}`);
    throw error;
  });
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
  // What each case's push did shows in the log from here on.
  adb('logcat', '-c');
};

/**
 * How Firebase delivered the case's push: at high priority the app starts
 * its short wake service, which Android logs; at normal priority it does
 * not.
 */
const priority = () =>
  adb('logcat', '-d').includes(`${pkg}/chat.dirac.DiracPushWakeService`) ? 'high' : 'normal';

/** The homeserver's port, which the device reaches through adb reverse. */
const reversePort = new URL(homeserver).port;
const awake = () => {
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
};

/**
 * Between the sender and the homeserver: passes everything on, except that
 * while `hold` is set it keeps the encrypted to-device messages (the room
 * keys) back, answering the sender as if they were sent, until `release`.
 */
const keyHolder = async () => {
  const held = [];
  const holder = { hold: false, held };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const body = new Uint8Array(Buffer.concat(chunks));
      /** @type {Record<string, string>} */
      const headers = {};
      Object.entries(request.headers).forEach(([name, value]) => {
        if (name !== 'host' && name !== 'content-length' && typeof value === 'string') {
          headers[name] = value;
        }
      });
      if (
        holder.hold &&
        request.method === 'PUT' &&
        request.url.startsWith('/_matrix/client/v3/sendToDevice/m.room.encrypted/')
      ) {
        held.push({ method: request.method, url: request.url, headers, body });
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      try {
        const answer = await fetch(new URL(request.url, homeserver), {
          method: request.method,
          headers,
          body: ['GET', 'HEAD'].includes(request.method) ? undefined : body,
        });
        response
          .writeHead(answer.status, {
            'content-type': answer.headers.get('content-type') ?? 'application/json',
          })
          .end(Buffer.from(await answer.arrayBuffer()));
      } catch {
        response.writeHead(502).end();
      }
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'the key holder listens');
  holder.url = `http://127.0.0.1:${address.port}`;
  holder.release = async () => {
    holder.hold = false;
    // In the order the sender sent them.
    await held.splice(0).reduce(
      (before, { method, url, headers, body }) =>
        before.then(async () => {
          const answer = await fetch(new URL(url, homeserver), { method, headers, body });
          assert.ok(answer.ok, `a held room key was refused: ${answer.status}`);
        }),
      Promise.resolve()
    );
  };
  holder.close = () => server.close();
  holder.holdKeys = () => {
    holder.hold = true;
  };
  return holder;
};

/** The encrypting sender, signed in as `account` through `url`. */
const startSender = async (url, { user, password }) => {
  const child = spawn(senderProgram, [], {
    env: {
      ...process.env,
      DIRAC_SENDER_HOMESERVER: url,
      DIRAC_SENDER_USER: user,
      DIRAC_SENDER_PASSWORD: password,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const answers = [];
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else answers.push(line);
  });
  const answer = () =>
    answers.length
      ? Promise.resolve(answers.shift())
      : new Promise((resolve) => {
          waiting.push(resolve);
        });
  assert.equal(await answer(), 'ready', 'the sender started');
  return {
    send: async (room, text) => {
      child.stdin.write(`send ${room} ${text}\n`);
      const said = await answer();
      assert.match(said, /^sent \$/, `the sender sent: ${said}`);
      return said.slice('sent '.length);
    },
    stop: () => {
      child.stdin.end('quit\n');
    },
  };
};

const [mine, second, writer] = await Promise.all(
  accounts.slice(0, 3).map((a) => device(homeserver, a))
);
const results = [];
const passed = (label) => {
  results.push(label);
  console.log(label);
};

const cases = async (holder, sender) => {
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
  const directWith = async (who, encrypted = false) => {
    const room = await writer.createRoom({
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [who.userId],
      initial_state: encrypted
        ? [
            {
              type: 'm.room.encryption',
              state_key: '',
              content: { algorithm: 'm.megolm.v1.aes-sha2' },
            },
          ]
        : [],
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
  const sealedLater = senderProgram ? await directWith(mine, true) : undefined;
  // The app takes in the new rooms before it goes.
  await sleep(8_000);

  // The app closed.
  await closeIfRunning();
  await writer.send(direct, 'Are you coming to the trailhead?');
  await shown('a message with the app closed', saying('Are you coming to the trailhead?'));
  passed(`closed: shown (push: ${priority()} priority)`);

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
    passed(`doze: shown (push: ${priority()} priority)`);
  } finally {
    shell('dumpsys deviceidle unforce');
    shell('dumpsys battery reset');
  }

  // Two accounts: the second is told of its own chat, under its own tag.
  await closeIfRunning();
  await writer.send(directOther, 'Did you get the map?');
  const forOther = await shown('a message for the second account', saying('Did you get the map?'));
  assert.ok(roomRecord(other, directOther)(forOther), 'told under the second account');
  passed(`two accounts: shown for each (push: ${priority()} priority)`);

  // A mention in a group room.
  await closeIfRunning();
  await writer.sendEvent(group, 'm.room.message', {
    msgtype: 'm.text',
    body: `${mine.userId} can you lead the hike?`,
    'm.mentions': { user_ids: [mine.userId] },
  });
  const mention = await shown('a mention', saying('can you lead the hike?'));
  assert.match(mention, /channel=messages_mentions/);
  passed(`mention: shown in Mentions and keywords (push: ${priority()} priority)`);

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
  passed(`encrypted: shown without its text (push: ${priority()} priority)`);

  if (sender) {
    // Its key comes with it: shown with its text.
    await closeIfRunning();
    const readable = await sender.send(sealed, 'Meet at the north gate');
    const kind = (
      await mine.get(`/rooms/${encodeURIComponent(sealed)}/event/${encodeURIComponent(readable)}`)
    ).type;
    assert.equal(kind, 'm.room.encrypted', 'the sender encrypted');
    await shown(
      'an encrypted message the phone can read',
      (record) => roomRecord(me, sealed)(record) && record.includes('Meet at the north gate')
    );
    passed(`encrypted with its key: shown with its text (push: ${priority()} priority)`);

    // Its key held back: told without its text, then with it once the
    // key came (with the next message's push).
    await closeIfRunning();
    holder.holdKeys();
    await sender.send(sealedLater, 'The key comes later');
    assert.ok(holder.held.length > 0, 'the room key was held back');
    const told = await shown(
      'an encrypted message without its key yet',
      roomRecord(me, sealedLater)
    );
    assert.match(told, /Encrypted message/);
    assert.ok(!told.includes('The key comes later'), 'shown before its key came');
    await holder.release();
    await closeIfRunning();
    await sender.send(sealedLater, 'Here is the key');
    const replaced = await shown(
      'the text in place of Encrypted message',
      (record) =>
        roomRecord(me, sealedLater)(record) &&
        record.includes('The key comes later') &&
        record.includes('Here is the key')
    );
    assert.ok(!/Encrypted message/.test(replaced), 'Encrypted message stayed');
    passed('encrypted, key later: told without its text, then shown with it');
  }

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

  // An invitation to each account, by the room's name, with the app closed.
  for (const [who, account, name] of [
    [mine, me, 'Summit dinner'],
    [second, other, 'Ridge cleanup'],
  ]) {
    await closeIfRunning();
    const invitedTo = await writer.createRoom({ preset: 'private_chat', name });
    await writer.invite(invitedTo, who.userId);
    const invitation = await shown(
      `an invitation for ${account}`,
      (record) => record.includes(`tag=invites|${account}`) && record.includes(name)
    );
    assert.match(invitation, /channel=invitations/);
  }
  passed('invitation: shown for each account while the app is closed');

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
  passed(`after a reboot: shown (push: ${priority()} priority)`);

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

const run = async () => {
  // The sender and its signed identity exist before the phone signs in, as
  // a contact's do: the phone knows them by the time they write.
  const holder = senderProgram ? await keyHolder() : undefined;
  const sender = senderProgram ? await startSender(holder.url, accounts[2]) : undefined;
  try {
    await cases(holder, sender);
  } finally {
    sender?.stop();
    holder?.close();
  }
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
