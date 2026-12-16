/* eslint-disable no-console, no-await-in-loop, no-restricted-syntax, no-loop-func */
// The way between the Android app's page and its backend, under the faults
// a phone can have on it: (a) one batch of the backend's messages lost,
// (b) one large batch whose separate fetch fails, (c) a throw while a batch
// is taken in, (d) one call that sends the page's messages lost. Each is
// made once, right before a switch to another room, and the room is
// watched: on the app of 2.0.0-alpha.7 (LINK_OLD=1) it stays on gray rows
// with "Write a draft…" for good; on the fixed app it opens by itself
// within about half a minute, and Copy Diagnostics names the fault.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two), ANDROID_SERIAL,
//   ANDROID_TEST_SCREENSHOTS (pictures), LINK_ONLY=a,b (some), LINK_OLD=1.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { _android as android } from 'playwright-core';
import { device } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { installRawLink } from './support/rawLink.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && accounts.length >= 2, 'DIRAC_TEST_HOMESERVER and two accounts');
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const OLD = process.env.LINK_OLD === '1';
const WATCH_MS = Number(process.env.LINK_WATCH_MS ?? (OLD ? 60_000 : 45_000));
const shots = process.env.ANDROID_TEST_SCREENSHOTS ?? 'tmp/android-link-faults';
mkdirSync(shots, { recursive: true });
const PATIENCE = 90_000;

const shell = (command) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), 'shell', command], {
    encoding: 'utf8',
  }).trim();
const pid = () => shell(`pidof ${pkg} || true`);
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = async (what, check, timeout = PATIENCE) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await Promise.resolve()
      .then(check)
      .catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what}: not in ${timeout} ms`);
    await sleep(500);
  }
};
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');

const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const found = await until("the app's page", () =>
    phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1)
      ?.page()
  );
  await until('the app', () =>
    found.evaluate(
      () =>
        document.readyState === 'complete' && document.querySelector('#root')?.childElementCount > 0
    )
  );
  return found;
};

/** Signs `account` in through the backend, on a connection of its own. */
const signIn = async (page, { user, password }) => {
  if (!OLD) await page.evaluate(installRawLink);
  return page.evaluate(
    ({ server, name, secret, old }) =>
      new Promise((resolve, reject) => {
        const internals = /** @type {any} */ (window).__TAURI_INTERNALS__;
        let account;
        let send;
        const onDown = (/** @type {any} */ down) => {
          if (down?.t !== 'res') return;
          if (!down.ok) reject(new Error(`sign-in step ${down.id} failed`));
          else if (down.id === 1) {
            account = down.result.account;
            send({ t: 'req', id: 2, account, method: 'auth.discover', params: { server } });
          } else if (down.id === 2) {
            send({
              t: 'req',
              id: 3,
              account,
              method: 'auth.loginPassword',
              params: { server, user: name, password: secret },
            });
          } else resolve(undefined);
        };
        setTimeout(() => reject(new Error('sign-in: no answer in 60 s')), 60_000);
        const first = { t: 'req', id: 1, method: 'accounts.beginLogin', params: {} };
        if (old) {
          const channel = internals.transformCallback((/** @type {any} */ batch) =>
            [].concat(Array.isArray(batch) ? batch : batch?.message ?? []).forEach(onDown)
          );
          internals
            .invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` })
            .then((/** @type {number} */ connection) => {
              send = (/** @type {any} */ message) =>
                internals.invoke('plugin:dirac-host-tauri|send', {
                  connection,
                  messages: [message],
                });
              return send(first);
            })
            .catch(reject);
        } else {
          /** @type {any} */ (window)
            .__diracRawLink(onDown)
            .then((/** @type {any} */ link) => {
              send = link.send;
              return send(first);
            })
            .catch(reject);
        }
      }),
    { server: homeserver, name: user, secret: password, old: OLD }
  );
};

/**
 * Makes fault `fault` once in the page. Old app: Tauri's channel (its
 * callback in `__TAURI_INTERNALS__.callbacks`, its fetch of a large batch)
 * and the `send` call's answer. Fixed app: its requests for messages under
 * the media scheme and the `send` call itself.
 */
const arm = (page, fault) =>
  page.evaluate(
    ({ which, old }) => {
      const w = /** @type {any} */ (window);
      const internals = w.__TAURI_INTERNALS__;
      w.__linkFault = { which, done: false };
      const made = w.__linkFault;
      const realFetch = w.__realFetch ?? window.fetch.bind(window);
      w.__realFetch = realFetch;
      // (d): the page's postMessage to the app; the old app needs its
      // answer, the fixed one does not get the call at all.
      if (which === 'd' && !w.__realIpc) {
        w.__realIpc = w.ipc;
        const real = w.__realIpc;
        w.ipc = {
          postMessage(/** @type {string} */ data) {
            const f = w.__linkFault;
            if (f?.which === 'd' && !f.done && data.includes('plugin:dirac-host-tauri|send')) {
              f.done = true;
              if (old) {
                // Handled by the backend, never answered.
                const { callback, error } = JSON.parse(data);
                internals.callbacks.set(callback, () => undefined);
                internals.callbacks.set(error, () => undefined);
              } else {
                return undefined;
              }
            }
            return real.postMessage(data);
          },
        };
        if (w.ipc === real) throw new Error('window.ipc cannot be replaced');
      }
      if (which === 'e') {
        // As if the webview ran no script the app sends it any more (wry's
        // looper let go of its pipe): no call is answered, no channel batch
        // arrives. What the page fetches itself still works.
        made.done = true;
        const { callbacks } = internals;
        for (const [id] of callbacks) callbacks.set(id, () => undefined);
        callbacks.set = function dropping(/** @type {number} */ id) {
          return Map.prototype.set.call(this, id, () => undefined);
        };
      }
      if (old && (which === 'a' || which === 'c')) {
        // The channel's callback: every registered callback gets a wrapper
        // that acts on the first channel batch only.
        for (const [id, callback] of internals.callbacks) {
          internals.callbacks.set(id, (/** @type {any} */ data) => {
            const f = w.__linkFault;
            const batch = data && 'index' in data && Array.isArray(data.message) && data.message;
            if (f && !f.done && batch) {
              if (f.which === 'a') {
                f.done = true;
                return undefined;
              }
              // A batch with a snapshot in it: taking in its first message throws.
              if (batch.some((/** @type {any} */ down) => down.t === 'snap')) {
                f.done = true;
                batch.forEach = () => {
                  throw new Error('a message could not be taken in');
                };
              }
            }
            return callback(data);
          });
        }
      }
      if (old && which === 'b') {
        window.fetch = async (input, init) => {
          const url = String(input instanceof Request ? input.url : input);
          const f = w.__linkFault;
          if (f && !f.done && url.includes('__TAURI_CHANNEL__')) {
            f.done = true;
            // The body is taken from the app; it never reaches the page.
            await realFetch(input, init).then((r) => r.arrayBuffer());
            throw new TypeError('Failed to fetch');
          }
          return realFetch(input, init);
        };
      }
      if (!old && which !== 'd') {
        window.fetch = async (input, init) => {
          const url = String(input instanceof Request ? input.url : input);
          const f = w.__linkFault;
          if (!f || f.done || !url.includes('/link/take')) return realFetch(input, init);
          const response = await realFetch(input, init);
          const body = await response.text();
          const taken = JSON.parse(body);
          if (taken.downs?.length === 0) return new Response(body, response);
          if (f.which === 'b' && body.length < 8192) return new Response(body, response);
          f.done = true;
          if (f.which === 'c') {
            // Taking in the first snapshot throws.
            const at = taken.downs.findIndex((/** @type {any} */ down) => down.t === 'snap');
            if (at < 0) {
              f.done = false;
              return new Response(body, response);
            }
            taken.downs[at] = new Proxy(taken.downs[at], {
              get(target, key) {
                if (key === 'data' || key === 'ops')
                  throw new Error('a message could not be taken in');
                return target[key];
              },
            });
            const fake = new Response('{}', response);
            fake.json = async () => taken;
            return fake;
          }
          // Lost on its way, after the app made it.
          throw new TypeError('Failed to fetch');
        };
      }
      return true;
    },
    { which: fault, old: OLD }
  );

const look = (page) =>
  page.evaluate(() => {
    const composer = document.querySelector('[data-testid="room-composer"]');
    const text = composer?.innerText ?? '';
    return {
      hash: decodeURIComponent(window.location.hash),
      timeline: !!document.querySelector('[data-testid="timeline"]'),
      canSend: text.includes('Send a message'),
      draftOnly: text.includes('Write a draft'),
      banner: document.body.innerText.includes('has not loaded yet'),
      roomRows: document.querySelectorAll('[data-room-id]').length,
      faultDone: /** @type {any} */ (window).__linkFault?.done ?? false,
    };
  });

/** What Copy Diagnostics copies, with the developer tools on. */
const copyDiagnostics = async (page) => {
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__copied = undefined;
    navigator.clipboard.writeText = async (text) => {
      w.__copied = text;
    };
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  // On a phone the rail is behind the room: from Home.
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await sleep(1_500);
  await page.getByTestId('account-tab').click({ timeout: 20_000 });
  await button('Developer Tools').first().click({ timeout: 20_000 });
  await button('Copy Diagnostics').first().click({ timeout: 20_000 });
  const text = await until('the copied diagnostics', () =>
    page.evaluate(() => /** @type {any} */ (window).__copied)
  );
  return text;
};

// Rooms: one to start in, one per fault. Room (b) has long messages, so the
// first page of its timeline goes as one batch well over 8 KB.
const [mine, other] = await Promise.all(accounts.slice(0, 2).map((one) => device(homeserver, one)));
const FAULTS = (process.env.LINK_ONLY ?? 'a,b,c,d,e').split(',');
const names = ['Start', ...FAULTS.flatMap((f) => [`Fault ${f}`, `Then ${f}`])];
const rooms = {};
for (const name of names) {
  const roomId = await mine.createRoom({ name, preset: 'private_chat', invite: [other.userId] });
  await other.join(roomId);
  const long = name === 'Fault b';
  for (let n = 0; n < (long ? 40 : 6); n += 1) {
    await other.send(
      roomId,
      long ? `${name} line ${n} ${'word '.repeat(120)}` : `${name} line ${n}`
    );
  }
  rooms[name] = roomId;
}
log('rooms made:', names.join(', '));

shell(`pm clear ${pkg}`);
shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
const start = async (fresh) => {
  if (!fresh) {
    shell(`am force-stop ${pkg}`);
    await sleep(1_000);
  }
  // On screen: an app started behind a dark or locked screen is not resumed.
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
  shell(`am start -n ${pkg}/.MainActivity`);
  const found = await attach();
  log('resumed:', shell('dumpsys activity activities | grep topResumedActivity || true').trim());
  return found;
};
let page = await start(true);
await page.evaluate(() => {
  const stored = JSON.parse(localStorage.getItem('settings') ?? '{}');
  localStorage.setItem('settings', JSON.stringify({ ...stored, developerTools: true }));
});
await signIn(page, accounts[0]);
await page.reload();
await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
const later = page.getByRole('button', { name: /Later|Not now|Skip/ });
if (
  await later
    .first()
    .isVisible()
    .catch(() => false)
)
  await later.first().click();

const open = (roomId) =>
  page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, roomId);
const loaded = async (roomId, ms) =>
  until(
    'the room',
    async () => {
      const seen = await look(page);
      return seen.hash.includes(roomId) && seen.timeline && seen.canSend ? seen : undefined;
    },
    ms
  );

await open(rooms.Start);
await loaded(rooms.Start, PATIENCE);
log('signed in, the first room is open');

const results = {};
const traffic = (roomId, ms, long = true) => {
  const end = Date.now() + ms;
  return (async () => {
    let n = 0;
    while (Date.now() < end) {
      await other
        .send(roomId, long ? `burst ${n} ${'word '.repeat(400)}` : `burst ${n}`)
        .catch(() => undefined);
      n += 1;
      await sleep(400);
    }
  })();
};
const logcat = (args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), 'logcat', ...args], {
    encoding: 'utf8',
    maxBuffer: 67_108_864,
  });
const WITNESS = /data not found|IPC custom protocol failed|custom protocol timed out/;
if (FAULTS.includes('freeze')) {
  // The unmodified app, frozen by Android's own freezer while the backend
  // sends batches of 8 KB and more, then thawed and opened from its icon.
  logcat(['-c']);
  const big = rooms['Fault freeze'];
  const rounds = Number(process.env.LINK_FREEZE_ROUNDS ?? 20);
  const outcome = [];
  for (let round = 0; round < rounds; round += 1) {
    const roomId = round % 2 === 0 ? big : rooms['Then freeze'];
    const busy = traffic(big, 60_000);
    await open(roomId);
    await loaded(roomId, 30_000).catch(() => undefined);
    shell('input keyevent KEYCODE_HOME');
    await sleep(1_000 + Math.random() * 6_000);
    const app = pid();
    shell(`am freeze --sticky ${app}`);
    await sleep(5_000 + Math.random() * 30_000);
    shell(`am unfreeze --sticky ${app}`);
    shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    await sleep(2_000);
    const next = round % 2 === 0 ? rooms['Then freeze'] : big;
    const since = Date.now();
    await open(next);
    const ok = await loaded(next, 30_000).then(
      () => Date.now() - since,
      () => undefined
    );
    await busy;
    const witness = logcat(['-d'])
      .split('\n')
      .filter((line) => WITNESS.test(line));
    outcome.push({ round, opened: ok, witness: witness.length });
    log(`freeze round ${round}:`, JSON.stringify(outcome.at(-1)), witness.slice(0, 3).join(' | '));
    if (ok === undefined) {
      await page.screenshot({ path: `${shots}/freeze-stuck.png` }).catch(() => undefined);
      writeFileSync(`${shots}/freeze-logcat.txt`, logcat(['-d']));
      break;
    }
  }
  results.freeze = outcome;
}
if (FAULTS.includes('n')) {
  // The normal case: room open times, message delay, and the app's CPU while idle.
  const times = [];
  for (let n = 0; n < 6; n += 1) {
    const roomId = n % 2 === 0 ? rooms['Fault n'] : rooms['Then n'];
    const since = Date.now();
    await open(roomId);
    await loaded(roomId, 30_000);
    times.push(Date.now() - since);
    await sleep(4_000);
  }
  const delays = [];
  for (let n = 0; n < 5; n += 1) {
    const text = `delay probe ${n} ${Date.now()}`;
    const since = Date.now();
    await other.send(rooms['Then n'], text);
    await until('the message', () =>
      page.evaluate((t) => document.body.innerText.includes(t), text)
    );
    delays.push(Date.now() - since);
  }
  const cpu = async (label) => {
    const ticks = () => {
      const fields = shell(`cat /proc/${pid()}/stat`).split(') ')[1].split(' ');
      return Number(fields[11]) + Number(fields[12]);
    };
    const before = ticks();
    await sleep(60_000);
    return { [label]: ticks() - before };
  };
  const front = await cpu('frontTicksPerMinute');
  shell('input keyevent KEYCODE_HOME');
  await sleep(5_000);
  const back = await cpu('backgroundTicksPerMinute');
  shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  results.n = { roomOpenMs: times, messageDelayMs: delays, ...front, ...back };
  log('normal:', JSON.stringify(results.n));
}
if (FAULTS.includes('probe')) {
  // What the page takes at rest, in front and in the background, and which
  // of the app's processes spends the CPU.
  const minutes = Number(process.env.LINK_PROBE_MIN ?? 3);
  await open(rooms['Fault probe']);
  await loaded(rooms['Fault probe'], PATIENCE);
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__probe = { takes: [], shown: [] };
    document.addEventListener('visibilitychange', () =>
      w.__probe.shown.push([Math.round(performance.now()), document.visibilityState])
    );
    const plain = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const answer = await plain(input, init);
      if (url.includes('link/take')) {
        const one = [Math.round(performance.now()), document.visibilityState, answer.status];
        w.__probe.takes.push(one);
        answer
          .clone()
          .json()
          .then(
            (/** @type {any} */ taken) => {
              one.push(
                taken.downs.map((/** @type {any} */ d) =>
                  [d.t, d.kind ?? d.sub ?? d.id, d.ops?.length]
                    .filter((x) => x !== undefined)
                    .join(':')
                )
              );
            },
            () => undefined
          );
      }
      return answer;
    };
  });
  const perProcess = () =>
    shell(
      `for p in $(pidof ${pkg}) $(ps -A -o PID,NAME | grep sandboxed_process | awk '{print $1}'); do ` +
        `t=$(cut -d')' -f2 /proc/$p/stat | awk '{print $12+$13}'); echo "$p $(cat /proc/$p/comm) $t"; done`
    );
  const at = (label) => log(`${label}:`, perProcess().replace(/\n/g, ' | '));
  at('front start');
  await sleep(minutes * 60_000);
  at('front end');
  shell('input keyevent KEYCODE_HOME');
  await sleep(2_000);
  shell('input keyevent KEYCODE_SLEEP');
  await sleep(5_000);
  at('back start');
  await other.send(rooms['Fault probe'], `probe while away ${Date.now()}`);
  await sleep(minutes * 60_000);
  at('back end');
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
  shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  await sleep(10_000);
  const probed = await page.evaluate(() => /** @type {any} */ (window).__probe);
  writeFileSync(`${shots}/probe.json`, JSON.stringify(probed, null, 1));
  log('probe: takes', probed.takes.length, 'visibility', JSON.stringify(probed.shown));
  const kinds = {};
  for (const take of probed.takes) for (const k of take[3] ?? []) kinds[k] = (kinds[k] ?? 0) + 1;
  log('probe: kinds', JSON.stringify(kinds));
  results.probe = { takes: probed.takes.length, shown: probed.shown, kinds };
}
if (FAULTS.includes('idle')) {
  // At rest: CPU ticks and context switches of the app's process and its
  // webview's renderer, in front and in the background with the screen off.
  const minutes = Number(process.env.LINK_IDLE_MIN ?? 10);
  const runs = Number(process.env.LINK_IDLE_RUNS ?? 3);
  const sample = () => {
    const out = shell(
      `for p in $(pidof ${pkg}) $(ps -A -o PID,NAME | grep sandboxed_process | awk '{print $1}'); do ` +
        `t=$(cut -d')' -f2 /proc/$p/stat | awk '{print $12+$13}'); ` +
        `c=$(cat /proc/$p/task/*/status 2>/dev/null | grep ctxt_switches | awk '{s+=$2} END {print s}'); ` +
        `echo "$p $t $c"; done`
    );
    return Object.fromEntries(
      out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [p, t, c] = line.trim().split(/\s+/);
          return [p, { ticks: Number(t), switches: Number(c) }];
        })
    );
  };
  const spent = (before, after) => {
    const both = Object.keys(after).filter((p) => p in before);
    return {
      ticks: both.reduce((sum, p) => sum + after[p].ticks - before[p].ticks, 0),
      switches: both.reduce((sum, p) => sum + after[p].switches - before[p].switches, 0),
      processes: both.length,
    };
  };
  await open(rooms['Fault idle']);
  await loaded(rooms['Fault idle'], PATIENCE);
  // How often the page asks for messages, and whether it was hidden then.
  const asked = () =>
    page
      .evaluate(() => {
        const w = /** @type {any} */ (window);
        if (!w.__takes) {
          w.__takes = { shown: 0, hidden: 0 };
          const plain = window.fetch.bind(window);
          window.fetch = (input, init) => {
            if (String(input instanceof Request ? input.url : input).includes('link/take')) {
              w.__takes[document.visibilityState === 'hidden' ? 'hidden' : 'shown'] += 1;
            }
            return plain(input, init);
          };
        }
        return { ...w.__takes };
      })
      .catch(() => undefined);
  await asked();
  await sleep(30_000);
  const idle = [];
  for (let run = 0; run < runs; run += 1) {
    const askedBefore = await asked();
    let before = sample();
    await sleep(Number(process.env.LINK_IDLE_FRONT_MIN ?? minutes) * 60_000);
    const front = spent(before, sample());
    shell('input keyevent KEYCODE_HOME');
    await sleep(2_000);
    shell('input keyevent KEYCODE_SLEEP');
    await sleep(5_000);
    before = sample();
    // Messages that come while the app is away show when it is back.
    const away = `while away ${run} ${Date.now()}`;
    for (let n = 0; n < 3; n += 1) await other.send(rooms['Fault idle'], `${away} ${n}`);
    await sleep(minutes * 60_000);
    const back = spent(before, sample());
    shell('input keyevent KEYCODE_WAKEUP');
    shell('wm dismiss-keyguard');
    shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    await sleep(10_000);
    const fine = await loaded(rooms['Fault idle'], 30_000)
      .then(() =>
        until(
          'the messages sent while away',
          () => page.evaluate((text) => document.body.innerText.includes(text), `${away} 2`),
          30_000
        )
      )
      .then(
        () => true,
        () => false
      );
    const askedAfter = await asked();
    const takes =
      askedBefore && askedAfter
        ? {
            shown: askedAfter.shown - askedBefore.shown,
            hidden: askedAfter.hidden - askedBefore.hidden,
          }
        : undefined;
    idle.push({ run, front, back, backAgain: fine, takes });
    log(`idle run ${run}:`, JSON.stringify(idle.at(-1)));
  }
  results.idle = idle;
}
for (const fault of FAULTS.filter(
  (f) => f !== 'freeze' && f !== 'n' && f !== 'idle' && f !== 'probe'
)) {
  const roomId = rooms[`Fault ${fault}`];
  // Start from a room that shows; the fault comes with the switch.
  const fine = await look(page).catch(() => undefined);
  if (!fine?.canSend) {
    page = await start(false);
    await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
    await open(rooms.Start);
    await loaded(rooms.Start, PATIENCE);
  }
  await arm(page, fault);
  // The room the fault comes with, then another: a fault that holds up
  // only what is sent after it shows in the second.
  const watch = async (id, label) => {
    const since = Date.now();
    await open(id);
    let shot = false;
    let seen;
    while (Date.now() - since < WATCH_MS) {
      seen = await look(page).catch(() => undefined);
      if (seen?.hash.includes(id) && seen.timeline && seen.canSend) {
        return { opened: Date.now() - since, seen };
      }
      if (!shot && Date.now() - since > 15_000) {
        shot = true;
        await page.screenshot({ path: `${shots}/${label}-15s.png` }).catch(() => undefined);
      }
      await sleep(500);
    }
    await page.screenshot({ path: `${shots}/${label}-end.png` }).catch(() => undefined);
    return { opened: undefined, seen };
  };
  const first = await watch(roomId, `${fault}-first`);
  const then =
    first.opened === undefined ? undefined : await watch(rooms[`Then ${fault}`], `${fault}-then`);
  const { seen } = then ?? first;
  const opened =
    first.opened === undefined || then?.opened === undefined
      ? undefined
      : Math.max(first.opened, then.opened);
  const result = {
    first: first.opened,
    then: then?.opened,
    opened,
    faultMade: seen?.faultDone,
    seen,
  };
  if (!OLD) {
    const text = await copyDiagnostics(page).catch((error) => `could not copy: ${error}`);
    writeFileSync(`${shots}/${fault}-diagnostics.json`, text);
    result.notes = [
      ...new Set(
        [...String(text).matchAll(/"kind":\s*"((?:link|stream|backend)-[a-z-]+)"/g)].map(
          (m) => m[1]
        )
      ),
    ];
  }
  results[fault] = result;
  log(`fault ${fault}:`, JSON.stringify(result));
}
console.log(JSON.stringify(results, null, 2));
writeFileSync(`${shots}/results.json`, JSON.stringify(results, null, 2));
const faulted = Object.entries(results).filter(
  ([f]) => !['freeze', 'n', 'idle', 'probe'].includes(f)
);
const failed = OLD
  ? faulted.filter(([, r]) => r.opened !== undefined || !r.faultMade)
  : faulted.filter(([, r]) => !r.faultMade || r.opened === undefined || r.opened > 35_000);
console.log(
  failed.length === 0
    ? 'LINK-FAULTS: as expected'
    : `LINK-FAULTS: unexpected ${failed.map(([f]) => f)}`
);
process.exit(failed.length === 0 ? 0 : 1);
