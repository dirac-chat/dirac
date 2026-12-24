// Checks and measures what the app has when it opens after pushes: the
// messages they told of, and what else came meanwhile, are to be in the
// app's stores already.
//
// The check (left out by PUSH_SYNC_CHECK=0): pushes come for an encrypted
// room and one without encryption while a muted room gets messages no push
// tells of. Then the homeserver and the phone's network go away and the app
// opens, once with its process still there and once without: every message is
// in its room, the notifications stayed, and until then nothing was marked
// read nor the user shown as online.
//
// The figures (PUSH_SYNC_ROUNDS rounds of each, 0 for none), each with the
// process there (`alive`, 35 s after the app left the screen) and ended
// (`closed`), with and without encryption:
//
// - from the app's start to its room list showing that there are new messages
//   (and how many it counts), and from there on a tap on the room until its
//   last message is on screen;
// - `tap`: from a tap on the notification until that message is on screen;
// - the requests and bytes (of answers) for the pushes and for the opening,
//   how long the pushes kept the phone awake (the run of the app's job) and
//   the processor time they took;
// - `burst`: the same for a conversation, a message every 5 s for a minute.
//
// The homeserver is reached through a proxy that takes PUSH_SYNC_DELAY ms
// (60) for a round trip, and with PUSH_SYNC_HOLD answers nothing for so many
// milliseconds from each opening on, as a homeserver under load. Each
// measurement notes this machine's load, and with PUSH_SYNC_MAX_LOAD waits for
// less, five minutes at most. Of the two accounts in DIRAC_TEST_ACCOUNTS the
// first is signed in, in PUSH_SYNC_ROOMS (30) more rooms, and the last writes.
// PUSH_SYNC_OUT names a file for the figures. Device needs as
// `android.push.mjs`, ANDROID_TEST_SENDER included.

/* eslint-disable no-await-in-loop, no-loop-func, no-restricted-syntax */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { createInterface } from 'node:readline';
import { device } from './support/homeserver.mjs';
import { startSlowProxy } from './support/slowProxy.mjs';
import { installRawLink } from './support/rawLink.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2 || !process.env.ANDROID_TEST_SENDER) {
  console.log('skipped: no homeserver, two accounts and ANDROID_TEST_SENDER');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const number = (name, otherwise) => Number(process.env[name] ?? otherwise);
const ROUNDS = number('PUSH_SYNC_ROUNDS', 3);
const ROOMS = number('PUSH_SYNC_ROOMS', 30);
const DELAY = number('PUSH_SYNC_DELAY', 60);
const HOLD = number('PUSH_SYNC_HOLD', 0);
const CHECK = process.env.PUSH_SYNC_CHECK !== '0';
const only = process.env.PUSH_SYNC_CASES?.split(',');
/** Each measurement waits for this machine's load to be below this, 5 min at most. */
const MAX_LOAD = number('PUSH_SYNC_MAX_LOAD', Infinity);
const MESSAGES = 5;
const PATIENCE = 90_000;
/** The app stops its syncs 30 s after it left the screen. */
const SYNCS_STOPPED = 35_000;
/** An account syncs for pushes at most once in this time. */
const NEXT_SYNC = 62_000;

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
const until = async (what, check, { timeout = PATIENCE, every = 300 } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    let problem = '';
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      problem = `: ${error instanceof Error ? error.message : error}`;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${problem}`);
    await sleep(every);
  }
};

/**
 * The app's page, over its WebView's own debugging socket: Playwright takes
 * a second and more to find a page, by when an opening is over. `script`
 * runs in the document there is and before anything else in the next ones.
 */
const attach = async (script) => {
  const current = await until("the app's process", pid, { every: 20 });
  const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${current}`).trim();
  const { webSocketDebuggerUrl: url } = await until(
    "the app's page",
    async () =>
      (
        await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      ).find((target) => target.type === 'page' && target.webSocketDebuggerUrl),
    { every: 20 }
  );
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('no connection to the page')), {
      once: true,
    });
  });
  let last = 0;
  const waiting = new Map();
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(String(data));
    const asked = waiting.get(id);
    waiting.delete(id);
    if (error) asked?.reject(new Error(error.message));
    else asked?.resolve(result);
  });
  socket.addEventListener('close', () => {
    waiting.forEach(({ reject }) => reject(new Error('the page is gone')));
    waiting.clear();
  });
  const ask = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error('the page is gone'));
        return;
      }
      last += 1;
      waiting.set(last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  const evaluate = async (run, argument) => {
    const { result, exceptionDetails } = await ask('Runtime.evaluate', {
      expression: `(${run})(${JSON.stringify(argument) ?? ''})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  };
  if (script) {
    await ask('Page.enable');
    await ask('Page.addScriptToEvaluateOnNewDocument', { source: script });
    await ask('Runtime.evaluate', { expression: script });
  }
  return {
    evaluate,
    close: () => {
      socket.close();
      adb('forward', '--remove', `tcp:${port}`);
    },
  };
};

/** The page draws: its own configuration is read and it has connected. */
const drawn = (page) =>
  until('the app to draw', () =>
    page.evaluate(() => document.readyState === 'complete' && !!document.querySelector('#root > *'))
  );

const signIn = (page, server, { user, password }) =>
  page.evaluate(
    ({ address, name, secret }) =>
      new Promise((resolve, reject) => {
        let account;
        let send;
        const ask = (id, method, params) =>
          send({ t: 'req', id, ...(account ? { account } : {}), method, params });
        setTimeout(() => reject(new Error('sign-in: no answer in 60 s')), 60_000);
        /** @type {any} */ (window)
          .__diracRawLink((down) => {
            if (down?.t !== 'res') return;
            if (!down.ok) reject(new Error(`sign-in step ${down.id} failed`));
            else if (down.id === 1) {
              account = down.result.account;
              ask(2, 'auth.discover', { server: address });
            } else if (down.id === 2) {
              ask(3, 'auth.loginPassword', { server: address, user: name, password: secret });
            } else if (down.id === 3) resolve(undefined);
          })
          .then((link) => {
            send = link.send;
            return ask(1, 'accounts.beginLogin', {});
          })
          .catch(reject);
      }),
    { address: server, name: user, secret: password }
  );

/** Encrypts as any other client does. */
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
      return said.slice('sent '.length);
    },
    stop: () => child.stdin.end('quit\n'),
  };
};

/**
 * Runs in the page: notes by its clock the first frame that shows the room's
 * row, its count of unread messages and, in the opened room, the message.
 */
const watch = ({ room, count, event, text }) => {
  /** @type {any} */
  const page = window;
  if (page.__diracWatch?.event === event) return;
  const times = {};
  page.__diracWatch = { event, times };
  const shown = (element) => {
    const { width, top, bottom } = element.getBoundingClientRect();
    return width > 0 && bottom > 0 && top < window.innerHeight;
  };
  const note = (what) => {
    times[what] ??= Date.now();
  };
  const look = () => {
    if (page.__diracWatch?.event !== event) return;
    note('drawing');
    const row = document.querySelector(`[data-room-id="${room}"]`);
    if (row && shown(row)) {
      note('row');
      const badge = row.querySelector('[data-testid="unread-badge"]');
      const counted = Number(badge?.getAttribute('data-count') ?? 0);
      if (counted > 0) note('unread');
      if (counted >= count) note('counted');
      times.count = counted;
    }
    const timeline = document.querySelector('[data-testid="timeline"]');
    const message = timeline?.querySelector(`[data-message-id="${event}"]`);
    if (timeline?.querySelector('[data-message-id]')) note('timeline');
    if (message && shown(message) && message.textContent?.includes(text)) note('message');
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};
const watcher = (target) => `(${watch})(${JSON.stringify(target)})`;
const seen = (page) => page.evaluate(() => /** @type {any} */ (window).__diracWatch.times);
const openRow = (page, room) =>
  page.evaluate((id) => {
    /** @type {any} */
    const own = window;
    const row = document.querySelector(`[data-room-id="${id}"]`);
    const link = row?.querySelector('a') ?? row?.querySelector('button');
    delete own.__diracWatch.times.timeline;
    own.__diracWatch.times.pressed = Date.now();
    own.__diracWatch.times.countPressed = own.__diracWatch.times.count;
    link?.click();
    return !!link;
  }, room);
const toList = (page) =>
  page.evaluate(() => {
    window.location.hash = '#/home/';
  });

const proxy = await startSlowProxy({ homeserver, delay: DELAY });
const reach = () => adb('reverse', `tcp:${proxy.port}`, `tcp:${proxy.port}`);
reach();
/** This machine, which runs the emulator, has time for it. */
const calm = async () => {
  const deadline = Date.now() + 300_000;
  while (loadavg()[0] >= MAX_LOAD && Date.now() < deadline) await sleep(2_000);
};
/** Every request is answered and none was made for so long. */
const quiet = (ms = 3_000) =>
  until(
    'the requests to end',
    () => {
      const latest = Math.max(0, ...proxy.requests.map(({ at, done }) => done ?? at));
      return Date.now() - latest > ms;
    },
    { timeout: 60_000 }
  );
/** What the requests from `from` on were, and the bytes of their answers. */
const spent = (from, to = Infinity) => {
  const made = proxy.requests.filter(({ at }) => at >= from && at < to);
  const kinds = {};
  made.forEach(({ method, path, size = 0 }) => {
    const kind = `${method} ${path
      .split('?')[0]
      .replace(/^\/_matrix\/(client|media)\/(unstable\/)?/, '')
      .replace(/[!$@#][^/]+|%(21|24|40|23)[^/]+/g, '*')}`;
    kinds[kind] ??= { count: 0, bytes: 0 };
    kinds[kind].count += 1;
    kinds[kind].bytes += size;
  });
  return {
    count: made.length,
    bytes: made.reduce((sum, { size = 0 }) => sum + size, 0),
    kinds,
    /** Each request: when it came and was answered, and what it was. */
    trace: made.map(({ at, done, method, path, size, status }) => [
      at - from,
      (done ?? 0) - from,
      status,
      size,
      `${method} ${path}`,
    ]),
  };
};
const syncs = ({ kinds }) =>
  Object.entries(kinds)
    .filter(([kind]) => /\/sync$/.test(kind))
    .reduce((sum, [, { count }]) => sum + count, 0);

/**
 * How long Android held the phone awake for the app's work since the figures
 * were reset, in milliseconds: the run of the push worker's job.
 */
const awake = () => {
  const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
  return [
    ...shell(`dumpsys batterystats --charged ${pkg}`).matchAll(/ Job \S+: ([\dhms ]+) realtime/g),
  ]
    .flatMap(([, length]) => [...length.matchAll(/(\d+)(ms|h|m|s)/g)])
    .reduce((sum, [, value, unit]) => sum + Number(value) * units[unit], 0);
};
/** Processor time of the app's process so far, in milliseconds. */
const processor = () => {
  const fields = shell(`p=$(pidof ${pkg}) && cat /proc/$p/stat || true`)
    .split(') ')
    .at(-1)
    ?.split(' ');
  return fields && fields.length > 12 ? (Number(fields[11]) + Number(fields[12])) * 10 : 0;
};
const logged = (text) =>
  adb('logcat', '-d', '-s', 'DiracPush:*')
    .split('\n')
    .filter((line) => line.includes(text));

const [mine, writer] = await Promise.all(
  [accounts[0], accounts.at(-1)].map((one) => device(homeserver, one))
);
const room = async (name, { encrypted = false, direct = false } = {}) => {
  const id = await writer.createRoom({
    name,
    preset: 'private_chat',
    is_direct: direct,
    invite: [mine.userId],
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
  await mine.join(id);
  return id;
};

/** The app is off the screen; its process is there, its syncs are over. */
const alive = async () => {
  shell('input keyevent KEYCODE_HOME');
  await sleep(SYNCS_STOPPED);
};
/** The app is off the screen and Android ended its process. */
const closed = async () => {
  shell('input keyevent KEYCODE_HOME');
  await until('the process to end', () => {
    shell(`am kill ${pkg}`);
    return !pid();
  });
};

let sender;
let lastSync = 0;
/** One after the other; the last one's event and text. */
const write = async (id, encrypted, count, what) => {
  let event;
  let text;
  for (let i = 1; i <= count; i += 1) {
    text = `${what} ${i} of ${count}`;
    event = await (encrypted ? sender.send(id, text) : writer.send(id, text));
  }
  return { event, text };
};
const notified = (text) =>
  until(`the notification of "${text}"`, () =>
    shell('dumpsys notification --noredact').includes(text)
  );
/** Every push is handled, and what the app does after it. */
const settled = async (from) => {
  await quiet();
  await sleep(1_000);
  await quiet();
  if (syncs(spent(from))) lastSync = Date.now();
};
const start = (extra = '') => Number(shell(`date +%s%3N; am start ${extra} >/dev/null`));
const launcher = `-n ${pkg}/.MainActivity -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`;
/** As the notification's own intent (`DiracNotifications`). */
const tap = (id, event) =>
  `-n ${pkg}/.MainActivity -f 0x30000000 -a chat.dirac.action.OPEN_NOTIFICATION` +
  ` --es chat.dirac.extra.ACCOUNT '${mine.userId}' --es chat.dirac.extra.ROOM_ID '${id}'` +
  ` --es chat.dirac.extra.EVENT_ID '${event}' --es chat.dirac.extra.OPENS room`;

const figures = [];
/** Told without its requests, which PUSH_SYNC_OUT gets one by one. */
const say = (figure) => {
  // The load of this machine: busy, it slows the phone.
  const one = { load: Math.round(loadavg()[0]), ...figure };
  figures.push(one);
  // Kept as it goes: a run that fails later has measured until then.
  if (process.env.PUSH_SYNC_OUT) {
    writeFileSync(process.env.PUSH_SYNC_OUT, JSON.stringify({ delay: DELAY, figures }, null, 1));
  }
  const short = (part) => part && { ...part, kinds: undefined, trace: undefined };
  console.log(JSON.stringify({ ...one, opened: short(one.opened), pushed: short(one.pushed) }));
};

try {
  // Direct chats: Dirac notifies of their messages as it comes.
  const plain = await room('Plain', { direct: true });
  const sealed = await room('Sealed', { direct: true, encrypted: true });
  await mine.setAccountData('m.direct', { [writer.userId]: [plain, sealed] });
  // Sorted before the others, so that its row is drawn.
  const muted = await room('A muted room');
  await mine.put(`/pushrules/global/room/${encodeURIComponent(muted)}`, { actions: [] });
  for (let made = 0; made < ROOMS; made += 10) {
    await Promise.all(
      Array.from({ length: Math.min(10, ROOMS - made) }, async (_, i) => {
        const id = await room(`Filler ${made + i}`);
        await Promise.all(
          Array.from({ length: 25 }, (__, n) => writer.send(id, `Hello ${n} in ${made + i}`))
        );
      })
    );
  }
  // One of the 20 rooms with the latest activity: of the others only the
  // newest message comes with a sync in the background.
  await writer.send(muted, 'Hello');
  shell(`pm clear ${pkg}`);
  if (Number(shell('getprop ro.build.version.sdk')) >= 33) {
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  }
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
  shell('dumpsys battery unplug');
  start(launcher);
  let page = await attach();
  await drawn(page);
  await page.evaluate(installRawLink);
  await signIn(page, proxy.url, accounts[0]);
  await page.evaluate(() => window.location.reload());
  await until(
    'the pusher',
    async () =>
      (await mine.get('/pushers')).pushers.some((one) => one.app_id === pkg && one.data?.tag),
    { timeout: 180_000 }
  );
  // Started once the phone's device is there, so that it gets the keys.
  sender = await startSender(accounts.at(-1));
  await sleep(number('PUSH_SYNC_SETTLE', 30_000));
  await toList(page);

  /** Back at the room list with everything read, then off the screen. */
  const leave = async (how) => {
    // Asked once, on a connection that is metered.
    await page.evaluate(() => {
      const ask = [...document.querySelectorAll('button')];
      ask.find(({ textContent }) => textContent?.trim() === 'Wi-Fi only')?.click();
    });
    await toList(page);
    await sleep(2_000);
    await quiet();
    const wait = lastSync + NEXT_SYNC - Date.now();
    await how();
    if (how === alive) await sleep(Math.max(0, wait - SYNCS_STOPPED));
    adb('logcat', '-c');
    shell('dumpsys batterystats --reset');
  };
  /** The page after the app was started, with the watch in it. */
  const back = async (target, wasThere) => {
    if (wasThere) return;
    page.close();
    page = await attach(watcher(target));
  };

  /**
   * The room opened at `since` read by the user, for what comes next: a room
   * opens at its first new message. A touch says that somebody is there. The
   * first one also has the app keep the account online, with a request that
   * reads nothing, in any room.
   */
  const read = async (id, since) => {
    await until('the messages read', () => {
      shell('input tap 1050 1000');
      return proxy.requests.some(
        ({ at, method, path }) =>
          at >= since &&
          method === 'POST' &&
          /\/(receipt|read_markers)\b/.test(path) &&
          decodeURIComponent(path).includes(`/rooms/${id}/`)
      );
    });
  };

  const cases = ['alive', 'closed'].flatMap((state) =>
    ['plain', 'encrypted'].flatMap((kind) =>
      ['list', 'tap'].map((way) => ({ name: `${state}-${kind}-${way}`, state, kind, way }))
    )
  );
  for (let round = 1; round <= ROUNDS; round += 1) {
    for (const { name, state, kind, way } of cases) {
      if (only && !only.some((one) => name.includes(one))) continue; // eslint-disable-line no-continue
      const id = kind === 'plain' ? plain : sealed;
      const how = state === 'alive' ? alive : closed;
      await leave(how);
      await calm();
      const from = Date.now();
      const before = processor();
      const said = await write(id, kind !== 'plain', MESSAGES, `${name} ${round}:`);
      const target = { room: id, count: MESSAGES, ...said };
      await notified(said.text);
      await settled(from);
      const pushes = spent(from);
      const pushed = {
        awake: awake(),
        processor: processor() - before,
        requests: pushes.count,
        bytes: pushes.bytes,
        syncs: syncs(pushes),
        kinds: pushes.kinds,
        trace: pushes.trace,
      };
      if (state === 'alive') await page.evaluate(watch, target);
      await calm();
      const opening = Date.now();
      const load = Math.round(loadavg()[0]);
      if (HOLD) proxy.hold(HOLD);
      const began = start(way === 'list' ? launcher : tap(id, said.event));
      await back(target, state === 'alive');
      if (way === 'list') {
        await until('the new messages in the room list', async () => (await seen(page)).unread, {
          every: 50,
        });
        assert.ok(await openRow(page, id), 'the room opens');
      }
      await until('the message in its room', async () => (await seen(page)).message, { every: 50 });
      const times = await seen(page);
      // Where the time of a start goes: Android and the process until there
      // is a page, then the page's own code.
      const startup =
        state === 'closed'
          ? await page.evaluate(() => {
              const [loading] = /** @type {any[]} */ (performance.getEntriesByType('navigation'));
              const origin = performance.timeOrigin;
              return { page: origin, code: origin + loading.domContentLoadedEventEnd };
            })
          : undefined;
      await sleep(3_000);
      await quiet();
      const opened = spent(opening);
      await read(id, opening);
      const after = (what, origin) => (times[what] ? times[what] - origin : undefined);
      say({
        name,
        round,
        load,
        startup: startup && {
          page: Math.round(startup.page - began),
          code: Math.round(startup.code - began),
        },
        drawing: after('drawing', began),
        row: after('row', began),
        unread: after('unread', began),
        // All of them, and what the list counted when the room was opened.
        counted: after('counted', began),
        count: way === 'list' ? times.countPressed : undefined,
        timeline: way === 'list' ? after('timeline', times.pressed) : after('timeline', began),
        message: way === 'list' ? after('message', times.pressed) : after('message', began),
        opened: {
          requests: opened.count,
          bytes: opened.bytes,
          kinds: opened.kinds,
          trace: opened.trace,
        },
        pushed,
      });
    }
  }

  if (ROUNDS && (!only || only.includes('burst'))) {
    await leave(alive);
    const from = Date.now();
    const before = processor();
    let said;
    for (let i = 1; i <= 12; i += 1) {
      said = await write(sealed, true, 1, `burst ${i}:`);
      await sleep(5_000);
    }
    await notified(said.text);
    await settled(from);
    const made = spent(from);
    say({
      name: 'burst',
      pushed: {
        awake: awake(),
        processor: processor() - before,
        requests: made.count,
        bytes: made.bytes,
        syncs: syncs(made),
        kinds: made.kinds,
        trace: made.trace,
      },
    });
    await page.evaluate(watch, { room: sealed, count: 1, ...said });
    const opening = Date.now();
    start(launcher);
    await until('the room opens', () => openRow(page, sealed));
    await read(sealed, opening);
    await sleep(5_000);
  }

  if (CHECK) {
    for (const how of [alive, closed]) {
      const state = how === alive ? 'alive' : 'closed';
      await leave(how);
      const from = Date.now();
      const quietly = await write(muted, false, MESSAGES, `offline ${state} muted:`);
      const said = {
        plain: { room: plain, ...(await write(plain, false, MESSAGES, `offline ${state} plain:`)) },
        sealed: {
          room: sealed,
          ...(await write(sealed, true, MESSAGES, `offline ${state} sealed:`)),
        },
        muted: { room: muted, ...quietly },
      };
      await notified(said.plain.text);
      await notified(said.sealed.text);
      await settled(from);
      const made = spent(from);
      assert.ok(syncs(made) > 0, `${state}: the pushes brought no sync`);
      const marked = Object.keys(made.kinds).filter((kind) =>
        /receipt|read_markers|presence/.test(kind)
      );
      assert.deepEqual(marked, [], `${state}: read or presence from the background`);
      const online = proxy.requests.filter(
        ({ at, path }) =>
          at >= from && /\/sync\?/.test(path) && !path.includes('set_presence=offline')
      );
      assert.equal(online.length, 0, `${state}: a sync showed the user as online`);
      // The sync took no notification down.
      const there = shell('dumpsys notification --noredact');
      assert.ok(there.includes(said.plain.text), `${state}: the notification went`);
      assert.ok(there.includes(said.sealed.text), `${state}: the encrypted one's went`);

      // Nothing of the homeserver and no network at all.
      const reached = proxy.requests.length;
      adb('reverse', '--remove', `tcp:${proxy.port}`);
      proxy.cutConnections();
      shell('cmd connectivity airplane-mode enable');
      try {
        const target = { count: 1, ...said.plain };
        if (how === alive) await page.evaluate(watch, target);
        start(launcher);
        await back(target, how === alive);
        for (const [kind, one] of Object.entries(said)) {
          await page.evaluate(watch, { count: 1, ...one });
          await until(`${state}: the ${kind} room in the list, without network`, async () =>
            page.evaluate((id) => !!document.querySelector(`[data-room-id="${id}"] a`), one.room)
          );
          assert.ok(await openRow(page, one.room), `${state}: the ${kind} room opens`);
          await until(
            `${state}: the ${kind} room's last message, without network`,
            async () => (await seen(page)).message,
            { timeout: 20_000 }
          );
          const missing = await page.evaluate(
            ({ text, count }) => {
              const all = document.querySelector('[data-testid="timeline"]')?.textContent ?? '';
              return Array.from({ length: count }, (_, i) =>
                text.replace(/\d+ of/, `${i + 1} of`)
              ).filter((part) => !all.includes(part));
            },
            { text: one.text, count: MESSAGES }
          );
          assert.deepEqual(missing, [], `${state}: missing in the ${kind} room`);
          await toList(page);
          await sleep(1_000);
        }
        assert.equal(proxy.requests.length, reached, 'the homeserver was reached');
        console.log(`${state}: opened without network, every message is in its room`);
      } finally {
        reach();
        shell('cmd connectivity airplane-mode disable');
      }
      await until(
        'the phone online again',
        () => shell('dumpsys connectivity').includes('VALIDATED'),
        { timeout: 60_000 }
      );
      await until('the app to sync again', () => proxy.requests.length > reached);
      await sleep(10_000);
    }
  }
  if (logged('brief sync').length) console.log(logged('brief sync').at(-1));
  page.close();

  const middle = (values) => {
    const sorted = values.filter((value) => value !== undefined).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : undefined;
  };
  const names = [...new Set(figures.map(({ name }) => name))];
  names.forEach((name) => {
    const those = figures.filter((one) => one.name === name);
    const of = (pick) => middle(those.map(pick));
    console.log(
      `${name.padEnd(22)} list ${of((one) => one.unread) ?? '-'} ms, message ${
        of((one) => one.message) ?? '-'
      } ms, opening ${of((one) => one.opened?.requests) ?? '-'} requests ${
        of((one) => one.opened?.bytes) ?? '-'
      } B; pushes ${of((one) => one.pushed.requests)} requests ${of(
        (one) => one.pushed.bytes
      )} B, awake ${of((one) => one.pushed.awake)} ms, processor ${of(
        (one) => one.pushed.processor
      )} ms`
    );
  });
  console.log('push sync: done');
} finally {
  sender?.stop();
  proxy.close();
  try {
    adb('reverse', '--remove', `tcp:${proxy.port}`);
  } catch {
    // Already gone.
  }
  shell('cmd connectivity airplane-mode disable');
  shell('dumpsys battery reset');
}
process.exit(0);
