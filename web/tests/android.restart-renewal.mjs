// The page's Restart on Android, for a window that stopped hearing from its
// backend, while the session is being renewed: the homeserver has carried the
// renewal out and takes the refresh token no more, but its answer is still on
// its way (`support/tokenGate.mjs`). The old process stays until the answer is
// stored, behind the window of the restart in the app's colors, and the
// account is signed in afterwards. With no renewal under way the app is back
// at once, as it is with a build whose backend can be made to hang
// (ANDROID_TEST_HANGS=1: a build of the test's own, not in the repository).
// An activity made anew in its process starts the app over the same way, and
// is tried too; ANDROID_TEST_WAY ("button", "activity") takes one of them.
//
// The build must be a release one that Android does not let be debugged, as a
// phone gets it: Android hides the processes of such an app from each other.
//
// Same needs as android.app.mjs; one account. It clears the app's data first.
/* eslint-disable no-console, no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { _android as android } from 'playwright-core';
import { androidDevices } from './support/androidDevice.mjs';
import { device } from './support/homeserver.mjs';
import { installRawLink, rawSignIn } from './support/rawLink.mjs';
import { tokenGate } from './support/tokenGate.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && account, 'DIRAC_TEST_HOMESERVER and an account');
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const PATIENCE = 90_000;
// How long the answer is held back: longer than the ten seconds after which
// Android freezes a process without a window.
const HELD = 16_000;
// How soon the app starts again where nothing is to be waited for.
const AT_ONCE = 4000;

const adb = (args, options = {}) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
const shell = (command) => adb(['shell', command]).toString().trim();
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
    await sleep(100);
  }
};
/** Processes Android started for the app since the log was cleared. */
const born = () =>
  shell('logcat -d -s ActivityManager:I')
    .split('\n')
    .map((line) => new RegExp(`Start proc (\\d+):${pkg.replaceAll('.', '\\.')}/`).exec(line)?.[1])
    .filter(Boolean);
const anew = (timeout) => until('a new process', () => born().at(-1), timeout);

const inFront = () =>
  /ResumedActivity[:=] *ActivityRecord\{\S+ \S+ (\S+)/.exec(
    shell('dumpsys activity activities')
  )?.[1] ?? '';

/** How much of the screen's middle is black, of a picture Android takes. */
const black = () => {
  const raw = adb(['exec-out', 'screencap']);
  const [width, height] = [raw.readUInt32LE(0), raw.readUInt32LE(4)];
  const head = raw.length - width * height * 4;
  let dark = 0;
  let all = 0;
  for (let y = Math.round(height * 0.2); y < height * 0.8; y += 16) {
    for (let x = 0; x < width; x += 16) {
      const at = head + (y * width + x) * 4;
      if (raw[at] + raw[at + 1] + raw[at + 2] < 12) dark += 1;
      all += 1;
    }
  }
  return dark / all;
};

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');
const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const page = await until("the app's page", () =>
    phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1)
      ?.page()
  );
  await page.waitForFunction(
    () => document.readyState === 'complete' && document.body.innerText.trim().length > 0,
    null,
    { timeout: PATIENCE }
  );
  return page;
};

/**
 * How the backend the page reaches has the account: `ready`, and what it
 * wants of the user (`ready, loggedOut`), as it was last told within `ms`; at
 * once when it is `wanted`.
 */
const standing = async (page, ms, wanted) => {
  await page.evaluate(installRawLink);
  return page.evaluate(
    ([user, wait, enough]) =>
      new Promise((resolve, reject) => {
        const items = {};
        let last = 'not there';
        /** @type {any} */
        let open;
        const done = () => {
          open?.close();
          resolve(last);
        };
        setTimeout(done, wait);
        const look = (/** @type {any} */ value) => {
          if (!value || typeof value !== 'object') return;
          if (value.phase && value.userId === user) items[user] = value;
          Object.values(value).forEach(look);
        };
        /** @type {any} */ (window)
          .__diracRawLink((down) => {
            if (down.sub !== 1) return;
            look(down);
            if (!items[user]) return;
            last = [items[user].phase, ...[items[user].attention ?? []].flat()].join(', ');
            if (last === enough) done();
          })
          .then((link) => {
            open = link;
            return link.send({ t: 'sub', id: 1, stream: 'accounts', params: {} });
          })
          .catch(reject);
      }),
    [userId, ms, wanted]
  );
};
const ready = async (page) => {
  const found = await standing(page, 30_000, 'ready');
  assert.match(found, /^ready(, (verify|recover))*$/, 'the account');
  await page.reload();
};

/** What the Restart button asks for. */
const press = (page, carry) =>
  page
    .evaluate((kept) => {
      /** @type {any} */ (window).__TAURI_INTERNALS__.invoke('plugin:dirac-host-tauri|restart', {
        carry: kept,
      });
    }, carry)
    .catch(() => undefined);

/** Presses it with nothing to wait for; how long the new process took. */
const atOnce = async (page, what) => {
  shell('logcat -c');
  const since = Date.now();
  await press(page);
  await anew(160_000);
  const took = Date.now() - since;
  console.log(`${what}: a new process after ${took} ms`);
  assert.ok(took < AT_ONCE, `${what}: ${took} ms`);
};

const { userId } = await device(homeserver, account);
const gate = await tokenGate(homeserver, { strictRefresh: true });
const { port } = new URL(gate.url);
/** The app starts over by `start` while a renewal's answer is held back. */
const throughRenewal = async (before, what, start) => {
  let page = before;
  const failures = [];
  let release = () => {};
  gate.hold = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const renewed = gate.renewed;
  shell('logcat -c');
  const from = gate.seen.length;
  const since = Date.now();
  gate.expire();
  await until('a renewal', () => gate.renewed > renewed).catch((error) => {
    throw new Error(`${error.message}; last asked: ${gate.seen.slice(-5).join(', ')}`);
  });
  // Said on a failure: what became of the renewal before.
  const said = shell('logcat -d')
    .split('\n')
    .filter((line) => line.includes('RustStdoutStderr'));
  shell('logcat -c');
  const pressed = Date.now();
  await start(page);
  let covered = 0;
  while (Date.now() - pressed < HELD) {
    const front = inFront();
    const dark = black();
    if (born().length) failures.push(`${Date.now() - pressed} ms: the old process has gone`);
    if (front.endsWith('.Restart')) covered += 1;
    if (dark > 0.5) failures.push(`${Date.now() - pressed} ms: black, ${dark.toFixed(2)}`);
    if (failures.length) break;
    await sleep(300);
  }
  const held = Date.now() - pressed;
  release();
  await anew();
  const back = Date.now() - pressed;
  page = await attach();
  // What a refused token does shows a while later.
  const after = await standing(page, 15_000);
  console.log(
    `${what}, a renewal under way: held ${held} ms, a new process after ${back} ms, ` +
      `${covered} looks at the restart's window, the account is ${after}, ` +
      `${gate.refused} refused renewals, ${gate.taken} requests with the new token`
  );
  if (!covered) failures.push("the restart's window was never in front");
  if (!/^ready(, (verify|recover))*$/.test(after)) failures.push(`the account is ${after}`);
  if (!gate.taken) failures.push('nothing was asked with the new token');
  if (gate.refused) failures.push('a spent refresh token was sent');
  if (failures.length) {
    said.forEach((line) => console.log(line.slice(0, 400)));
    gate.seen.slice(from).forEach((asked, n) => {
      const at = gate.times[from + n] - since;
      if (at < pressed - since + 5000 || asked.includes('refresh')) console.log(at, asked);
    });
    console.log('pressed at', pressed - since);
  }
  assert.deepEqual(failures, []);
  gate.mode = 'pass';
};

// The page's Restart, and an activity made in a process that had one, as a
// notification or a share makes it, which starts over the same way.
/** @type {[string, (page: any, carry?: any) => any][]} */
const ways = [
  ['the Restart button', press],
  [
    'the activity made anew',
    async () => {
      shell(`am start -n ${pkg}/.MainActivity -f 0x10008000`);
    },
  ],
];

adb(['reverse', `tcp:${port}`, `tcp:${port}`]);
try {
  shell(`pm clear ${pkg}`);
  // Asked for after the sign-in otherwise, and Android's question would cover
  // the window of the restart. There is none before Android 13.
  shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`);
  shell(`am start -n ${pkg}/.MainActivity`);
  let page = await attach();
  await rawSignIn(page, gate.url, account);
  await ready(page);

  await atOnce(page, 'no renewal under way');
  page = await attach();
  await ready(page);

  if (process.env.ANDROID_TEST_HANGS) {
    await press(page, 'HANG');
    await sleep(1000);
    await atOnce(page, 'a backend that hangs');
    page = await attach();
    await ready(page);
  }

  const only = process.env.ANDROID_TEST_WAY;
  for (const [what, start] of ways.filter(([way]) => !only || way.includes(only))) {
    await throughRenewal(page, what, start);
    page = await attach();
    await ready(page);
  }
  console.log('the login lives');
} finally {
  gate.close();
  try {
    adb(['reverse', '--remove', `tcp:${port}`]);
  } catch {
    // Gone with the device.
  }
}
process.exit(0);
