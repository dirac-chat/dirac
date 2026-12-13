// Measures how long a push takes from its delivery to this phone (Firebase
// hands it to the app) until Android is given the notification, through the
// real push path (homeserver, Dirac's gateway, Firebase), and how often the
// foreground service's "Checking for new messages" shows:
//
// - `closed`: the app's process ended, a message in a room without encryption;
// - `closed-encrypted`: the same, an encrypted message of a direct chat;
// - `alive-encrypted`: the app in the background, its process there;
// - `alive-dead-connections`: the same, its connections to the homeserver
//   dead since (the phone slept or changed networks);
// - `alive-just-cut`: the same, the connections dead a moment after they
//   were last used;
// - `closed-backlog`: `closed-encrypted`, with PUSH_SPEED_BACKLOG (4) older
//   messages on the phone whose keys never came;
// - `open`: the app on screen in another room;
// - `slow-homeserver`: the app's process ended, and a homeserver that answers
//   nothing for 10 s: only here may the placeholder show, not before the push
//   took some seconds, and it goes once the notification is there. Has no
//   budget of its own.
//
// The homeserver is reached through a proxy that takes PUSH_SPEED_DELAY ms
// (60) for a round trip and tells which requests each push made; over TLS and
// HTTP/2 with PUSH_SPEED_TLS_CERT and PUSH_SPEED_TLS_KEY, files of a
// certificate for `localhost` from an authority the phone trusts. Every
// account in DIRAC_TEST_ACCOUNTS but the last is signed in; the last writes.
// The first has PUSH_SPEED_ROOMS (0) other rooms.
//
// It fails when a case's median is over PUSH_SPEED_MEDIAN ms (1500) or its
// 95th percentile over PUSH_SPEED_P95 ms (3000), or the placeholder showed.
// PUSH_SPEED_REPORT=1 only reports. Device needs as `android.push.mjs`,
// ANDROID_TEST_SENDER included.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { _android as android } from 'playwright-core';
import { device } from './support/homeserver.mjs';
import { startSlowProxy } from './support/slowProxy.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2 || !process.env.ANDROID_TEST_SENDER) {
  console.log('skipped: no homeserver, two accounts and ANDROID_TEST_SENDER');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const number = (name, otherwise) => Number(process.env[name] ?? otherwise);
const ROUNDS = number('PUSH_SPEED_ROUNDS', 10);
const ROOMS = number('PUSH_SPEED_ROOMS', 0);
const DELAY = number('PUSH_SPEED_DELAY', 60);
const MEDIAN = number('PUSH_SPEED_MEDIAN', 1500);
const P95 = number('PUSH_SPEED_P95', 3000);
const BACKLOG = number('PUSH_SPEED_BACKLOG', 4);
const reportOnly = process.env.PUSH_SPEED_REPORT === '1';
const only = process.env.PUSH_SPEED_CASES?.split(',');
const PATIENCE = 90_000;
/** A well-formed message of a room key that does not exist. */
const lostCiphertext =
  'AwgAEiARERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMw';
/** The notification of the foreground service, by its ID (`DiracNotifications.ID_SERVICE`). */
const SERVICE_ID = '5';

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).toString();
const shell = (command) => adb('shell', command).trim();
const pid = () => shell(`pidof ${pkg} || true`);
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = async (what, check, timeout = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const value = await Promise.resolve()
      .then(check)
      .catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }
};

const phone = (await androidDevices(android)).find((one) => !serial || one.serial() === serial);
assert.ok(phone, 'no Android device');

const attach = async () => {
  const current = await until("the app's process", async () => Number(pid()));
  const page = await until("the app's page", async () =>
    phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1)
      ?.page()
  );
  await page.waitForFunction(() => document.readyState === 'complete', null, { timeout: PATIENCE });
  return page;
};

const signIn = (page, server, { user, password }) =>
  page.evaluate(
    ({ address, name, secret }) => {
      const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
      return new Promise((resolve, reject) => {
        let connection;
        let account;
        const ask = (id, method, params) =>
          invoke('plugin:dirac-host-tauri|send', {
            connection,
            messages: [{ t: 'req', id, ...(account ? { account } : {}), method, params }],
          });
        const channel = transformCallback((batch) => {
          const list = Array.isArray(batch) ? batch : batch?.message ?? [];
          [].concat(list).forEach((down) => {
            if (down?.t !== 'res') return;
            if (!down.ok) reject(new Error(`sign-in step ${down.id} failed`));
            else if (down.id === 1) {
              account = down.result.account;
              ask(2, 'auth.discover', { server: address });
            } else if (down.id === 2) {
              ask(3, 'auth.loginPassword', { server: address, user: name, password: secret });
            } else if (down.id === 3) resolve(undefined);
          });
        });
        setTimeout(() => reject(new Error('sign-in: no answer in 60 s')), 60_000);
        invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` })
          .then((id) => {
            connection = id;
            return ask(1, 'accounts.beginLogin', {});
          })
          .catch(reject);
      });
    },
    { address: server, name: user, secret: password }
  );

const startSender = async ({ user, password }) => {
  const child = spawn(process.env.ANDROID_TEST_SENDER, [], {
    env: {
      ...process.env,
      DIRAC_SENDER_HOMESERVER: homeserver,
      DIRAC_SENDER_USER: user,
      DIRAC_SENDER_PASSWORD: password,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'ready', 'the sender started');
  return {
    send: async (room, text) => {
      child.stdin.write(`send ${room} ${text}\n`);
      const said = (await lines.next()).value;
      assert.match(said, /^sent \$/, `the sender sent: ${said}`);
    },
    stop: () => child.stdin.end('quit\n'),
  };
};

/** How far the phone's clock is ahead of this one's, in milliseconds. */
const clockAhead = () => {
  const tries = Array.from({ length: 5 }, () => {
    const before = Date.now();
    const there = Number(shell('date +%s%3N'));
    const after = Date.now();
    return { took: after - before, ahead: there - (before + after) / 2 };
  });
  return Math.round(tries.sort((a, b) => a.took - b.took)[0].ahead);
};

/** What the phone's logs say of the pushes since they were last cleared, by its own clock. */
const phoneLog = () =>
  adb('logcat', '-b', 'main,system,events', '-d', '-v', 'epoch')
    .split('\n')
    .flatMap((line) => {
      const found = line.match(/^\s*(\d+)\.(\d{3})\s+\d+\s+\d+ \w ([^:]+?)\s*: (.*)$/);
      return found ? [{ at: Number(found[1] + found[2]), tag: found[3], text: found[4] }] : [];
    });

/** When the push reached the app, the notification and the placeholder were posted. */
const pushTimes = (log, room) => {
  const ours = log.filter(({ text }) => text.includes(pkg) || text.includes('push'));
  const posts = ours
    .filter(({ tag }) => tag === 'notification_enqueue')
    .map(({ at, text }) => ({ at, fields: text.replace(/^\[|\]$/g, '').split(',') }));
  const shown = posts.find(({ fields }) => fields[4]?.includes(room) && fields[2] === pkg);
  const placeholder = posts.find(({ fields }) => fields[3] === SERVICE_ID && fields[2] === pkg);
  const received = ours.find(
    ({ tag, text }) =>
      (tag === 'am_proc_start' && text.includes('FirebaseInstanceIdReceiver')) ||
      (tag === 'am_foreground_service_start' && text.includes('DiracPushWakeService')) ||
      (tag === 'DiracPush' && text.includes('push received'))
  );
  const marks = ours
    .filter(
      ({ tag, text }) =>
        /am_proc_(start|bound)|am_foreground_service_st/.test(tag) ||
        /backend started|accounts were restored|push was handled|push received|push speed/.test(
          text
        )
    )
    .map(({ at, tag, text }) => ({ at, what: `${tag}: ${text.slice(0, 110)}` }));
  return { received: received?.at, shown: shown?.at, placeholder: placeholder?.at, marks };
};

const percentile = (values, share) =>
  [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * share) - 1)];

const certificate = process.env.PUSH_SPEED_TLS_CERT;
const proxy = await startSlowProxy({
  homeserver,
  delay: DELAY,
  tls: certificate && {
    cert: readFileSync(certificate),
    key: readFileSync(process.env.PUSH_SPEED_TLS_KEY ?? ''),
  },
});
adb('reverse', `tcp:${proxy.port}`, `tcp:${proxy.port}`);
const people = await Promise.all(accounts.map((one) => device(homeserver, one)));
const [mine] = people;
const writer = people.at(-1);
const signedIn = accounts.slice(0, -1);

const directWith = async (who, encrypted) => {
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
  return room;
};

const close = async () => {
  shell('input keyevent KEYCODE_HOME');
  await until('the process to end', () => {
    shell(`am kill ${pkg}`);
    return !pid();
  });
};

let sender;
const failures = [];
try {
  const plain = await directWith(mine, false);
  const sealed = await directWith(mine, true);
  await mine.setAccountData('m.direct', { [writer.userId]: [plain, sealed] });
  for (let made = 0; made < ROOMS; made += 20) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      Array.from({ length: Math.min(20, ROOMS - made) }, async (_, i) => {
        const room = await writer.createRoom({
          name: `Filler ${made + i}`,
          preset: 'private_chat',
          invite: [mine.userId],
        });
        await mine.join(room);
        await writer.send(room, `Hello ${made + i}`);
      })
    );
  }
  shell(`pm clear ${pkg}`);
  if (Number(shell('getprop ro.build.version.sdk')) >= 33) {
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  }
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
  shell(`am start -n ${pkg}/.MainActivity`);
  const page = await attach();
  for (const account of signedIn) {
    // eslint-disable-next-line no-await-in-loop
    await signIn(page, proxy.url, account);
  }
  await page.reload();
  await until(
    'every pusher',
    async () =>
      (
        await Promise.all(
          people
            .slice(0, -1)
            .map(async (who) =>
              (await who.get('/pushers')).pushers.some((p) => p.app_id === pkg && p.data?.tag)
            )
        )
      ).every(Boolean),
    180_000
  );
  // Started once the phone's devices are there, so that they get the keys.
  sender = await startSender(accounts.at(-1));
  console.log(
    `phone: ${signedIn.length} account(s), ${
      ROOMS + 2
    } rooms, round trip ${DELAY} ms, Android ${shell('getprop ro.build.version.release')}`
  );
  // What the first sign-in and its first sync still do settles.
  await sleep(number('PUSH_SPEED_SETTLE', 30_000));

  const background = async () => {
    if (!pid()) {
      shell(`am start -n ${pkg}/.MainActivity`);
      await attach();
      await sleep(8_000);
    }
    shell('input keyevent KEYCODE_HOME');
    await sleep(6_000);
  };
  const plainly = (text) => writer.send(plain, text);
  const secretly = (text) => sender.send(sealed, text);
  const cases = [
    { name: 'closed', room: plain, before: close, send: plainly },
    { name: 'closed-encrypted', room: sealed, before: close, send: secretly },
    { name: 'alive-encrypted', room: sealed, before: background, send: secretly },
    {
      name: 'alive-dead-connections',
      room: sealed,
      // As after a sleep: nothing was said for a while when the push comes.
      before: async () => {
        await background();
        await sleep(6_000);
        proxy.cutConnections();
      },
      send: secretly,
    },
    {
      // As when the phone changes networks in the middle of a conversation:
      // the connections were in use a moment before.
      name: 'alive-just-cut',
      room: sealed,
      before: async () => {
        await background();
        adb('logcat', '-c');
        await secretly('Just before');
        await until('the message before it told', () =>
          adb('logcat', '-d').includes('a push was handled outcome=Notified')
        );
        proxy.cutConnections();
      },
      send: secretly,
      budget: 5_500,
    },
    {
      // Before the app is closed, so that it keeps them as unreadable.
      name: 'closed-backlog',
      room: sealed,
      prepare: async () => {
        await background();
        for (let i = 0; i < BACKLOG; i += 1) {
          adb('logcat', '-c');
          // eslint-disable-next-line no-await-in-loop
          const event = await writer.sendEvent(sealed, 'm.room.encrypted', {
            algorithm: 'm.megolm.v1.aes-sha2',
            ciphertext: lostCiphertext,
            device_id: writer.deviceId,
            sender_key: 'DzO9zAPTGQSmTzqS4tMsYvmUO1mGmIlIp5yjOeQyJTI',
            session_id: `MG2cbUTHRNbZV4Ar1GKwOSzYFPtQ4Yn4aNTKVQ1dGx${i % 10}`,
          });
          assert.ok(event);
          // eslint-disable-next-line no-await-in-loop
          await until('the unreadable message told', () =>
            adb('logcat', '-d').includes('a push was handled outcome=Notified')
          );
        }
      },
      before: close,
      send: secretly,
    },
    {
      name: 'open',
      room: sealed,
      before: async () => {
        shell(`am start -n ${pkg}/.MainActivity`);
        await attach();
        await sleep(6_000);
      },
      send: secretly,
    },
    {
      name: 'slow-homeserver',
      room: plain,
      before: close,
      send: async (text) => {
        await plainly(text);
        proxy.hold(10_000);
      },
      slow: true,
    },
  ].filter(({ name }) => !only || only.includes(name));

  for (const { name, room, prepare, before, send, slow, budget } of cases) {
    // eslint-disable-next-line no-await-in-loop
    await prepare?.();
    const times = [];
    const deliveries = [];
    let placeholders = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      /* eslint-disable no-await-in-loop */
      await before();
      adb('logcat', '-b', 'all', '-c');
      const ahead = clockAhead();
      const requestsBefore = proxy.requests.length;
      const sent = Date.now();
      await send(`Speed ${name} ${round}`);
      const result = await until(
        `the notification (${name}, round ${round})`,
        () => {
          const seen = pushTimes(phoneLog(), room);
          return seen.shown && seen;
        },
        120_000
      );
      // A placeholder still up, or one that comes after.
      await sleep(1_500);
      const { received, shown, placeholder, marks } = { ...result, ...pushTimes(phoneLog(), room) };
      const start = received ?? shown;
      const took = shown - start;
      times.push(took);
      deliveries.push(start - ahead - sent);
      if (placeholder) placeholders += 1;
      if (slow) {
        const service = marks.find(({ what }) => what.startsWith('am_foreground_service_start'));
        if (!service) failures.push(`${name}: no wake service in ${took} ms`);
        else if (service.at - start < 6_000) {
          failures.push(`${name}: the wake service started after ${service.at - start} ms`);
        }
        await until(
          'the wake service and its notification gone',
          () =>
            !shell(`dumpsys activity services ${pkg}`).includes('DiracPushWakeService') &&
            !shell('dumpsys notification --noredact').includes('Checking for new messages'),
          10_000
        );
      }
      if (round < 2 || took > P95 || process.env.PUSH_SPEED_VERBOSE) {
        console.log(
          `  ${name} ${round}: sent → phone ${start - ahead - sent} ms, phone → shown ${took} ms${
            placeholder ? `, placeholder at ${placeholder - start} ms` : ''
          }`
        );
        const lines = [
          ...marks.map(({ at, what }) => [at - start, what]),
          ...proxy.requests
            .slice(requestsBefore)
            .map(({ at, done, method, path, status, size }) => [
              at + ahead - start,
              `${method} ${path
                .split('?')[0]
                .replace(/(![^/]+|\$[^/]+|@[^/]+|%2[14][^/]+|%40[^/]+)/g, '…')} ${
                done ? `${status} in ${done - at} ms, ${size} bytes` : 'not answered'
              }`,
            ]),
        ]
          .filter(([at]) => at > -3_000 && at < took + 1_500)
          .sort(([a], [b]) => a - b);
        lines.forEach(([at, what]) => console.log(`    ${String(at).padStart(6)} ${what}`));
      }
      /* eslint-enable no-await-in-loop */
    }
    const median = percentile(times, 0.5);
    const slowest = percentile(times, 0.95);
    console.log(
      `${name}: phone → shown median ${median} ms, p95 ${slowest} ms, placeholder ${placeholders}/${ROUNDS}` +
        ` (${times.join(', ')}); sent → phone median ${percentile(deliveries, 0.5)} ms`
    );
    // eslint-disable-next-line no-continue
    if (slow) continue;
    if (median > (budget ?? MEDIAN) || slowest > (budget ?? P95))
      failures.push(`${name}: ${median}/${slowest} ms`);
    if (placeholders) failures.push(`${name}: placeholder shown ${placeholders} times`);
  }
} finally {
  sender?.stop();
  adb('reverse', '--remove', `tcp:${proxy.port}`);
  proxy.close();
}
if (!reportOnly) assert.deepEqual(failures, [], 'every case within its budget, no placeholder');
console.log(failures.length ? `over budget: ${failures.join('; ')}` : 'android push speed: ok');
process.exit(0);
