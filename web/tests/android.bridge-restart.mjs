/* eslint-disable no-console, no-await-in-loop, no-restricted-syntax, no-loop-func */
// The Android app's way between its page and its backend (Tauri's channel),
// under the faults a phone can have on it: (a) one batch of the backend's
// messages lost, (b) one large batch whose separate fetch fails, (d) one call
// that sends the page's messages never answered, (e) nothing the app sends
// the page arriving any more (wry's looper let go of its pipe). Each is made
// right before a switch to another room, which then stays on gray rows. A
// draft is typed there. The app's check names the fault in Copy Diagnostics
// (which works without the backend) and the banner "Dirac stopped
// responding to this screen." offers Restart; after it the room opens and
// the draft is there.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two), ANDROID_SERIAL,
//   ANDROID_TEST_SCREENSHOTS (pictures), LINK_ONLY=a,b (some).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { _android as android } from 'playwright-core';
import { device } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && accounts.length >= 2, 'DIRAC_TEST_HOMESERVER and two accounts');
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const OLD = true;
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
const signIn = async (page, { user, password }) =>
  page.evaluate(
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
      // The room's own messages, which show also with a draft in the composer.
      messages:
        document.querySelector('[data-testid="timeline"]')?.textContent?.includes(' line ') ??
        false,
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
const FAULTS = (process.env.LINK_ONLY ?? 'a,b,d,e').split(',');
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

const VERDICT = { a: 'channel', b: 'channel', d: 'send', e: 'nothing' };
const banner = () => page.getByTestId('bridge-stopped');
for (const fault of FAULTS) {
  const roomId = rooms[`Fault ${fault}`];
  const thenId = rooms[`Then ${fault}`];
  const fine = await look(page).catch(() => undefined);
  if (!fine?.canSend) {
    page = await start(false);
    await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
  }
  await open(rooms.Start);
  await loaded(rooms.Start, PATIENCE);
  await arm(page, fault);
  // The fault comes with a switch; one that holds up only what is sent
  // after it shows in the second room.
  const since = Date.now();
  let stuck = roomId;
  await open(roomId);
  const first = await loaded(roomId, 8_000).then(
    () => true,
    () => false
  );
  if (first) {
    stuck = thenId;
    await open(thenId);
  }
  await sleep(2_000);
  const draft = `kept through the restart ${fault} ${Date.now()}`;
  await page.locator('[data-testid="room-composer"] [contenteditable="true"]').click();
  await page.keyboard.type(draft);
  await banner().waitFor({ timeout: 90_000 });
  const bannerMs = Date.now() - since;
  await page.screenshot({ path: `${shots}/${fault}-banner.png` }).catch(() => undefined);
  const text = await copyDiagnostics(page);
  writeFileSync(`${shots}/${fault}-diagnostics.json`, text);
  const verdicts = [...String(text).matchAll(/"verdict":\s*"([a-z]+)"/g)].map((m) => m[1]);
  // Back from the settings to the stuck room, where the banner is.
  await page.keyboard.press('Escape').catch(() => undefined);
  await open(stuck);
  await banner().waitFor({ timeout: 20_000 });
  const before = pid();
  await banner().getByRole('button', { name: 'Restart' }).click();
  await until('a new process', () => (pid() && pid() !== before ? true : undefined), 30_000);
  page = await attach();
  await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
  const restarted = Date.now();
  await open(stuck);
  const opened = await until(
    'the room after the restart',
    async () => {
      const seen = await look(page);
      return seen.hash.includes(stuck) && seen.messages && !seen.draftOnly ? seen : undefined;
    },
    30_000
  ).then(
    () => Date.now() - restarted,
    () => undefined
  );
  const kept = await page
    .locator('[data-testid="room-composer"]')
    .innerText()
    .then((shown) => shown.includes(draft))
    .catch(() => false);
  await page.screenshot({ path: `${shots}/${fault}-after.png` }).catch(() => undefined);
  const result = { bannerMs, verdict: verdicts.at(-1), opened, kept };
  results[fault] = result;
  log(`fault ${fault}:`, JSON.stringify(result));
}
console.log(JSON.stringify(results, null, 2));
writeFileSync(`${shots}/results.json`, JSON.stringify(results, null, 2));
const failed = Object.entries(results).filter(
  ([f, r]) => r.verdict !== VERDICT[f] || r.opened === undefined || !r.kept
);
console.log(
  failed.length === 0
    ? 'BRIDGE-RESTART: as expected'
    : `BRIDGE-RESTART: unexpected ${failed.map(([f]) => f)}`
);
process.exit(failed.length === 0 ? 0 : 1);
