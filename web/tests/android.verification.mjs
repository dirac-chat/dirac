// Verifies a new sign-in with the Android app as the verified device, the
// app closed or in the background when the new device asks:
//
// - the app closed (its process ended), no push: the request is there when
//   the app opens, and the two verify each other;
// - the app closed, another account open in it: the new device asks Dirac's
//   push gateway to wake the phone, the push shows a notification that names
//   the sign-in, and a tap on it starts the app in that account's request;
// - the app in the background: the same, and the tap brings the app back.
//   There the phone declines;
// - a push with no request behind it, with the account's tag or a guessed
//   one: nothing shows;
// - the request given up while the app is closed: the new device has the
//   phone woken again, and the notification goes.
//
// The new devices are browsers, so this needs a browser server beside the
// device: PW_WS (Playwright's `run-server`) and BACKEND_TEST_URL, the web
// client it opens. It needs the test app (`chat.dirac.dev`, with the debug
// push receiver and WebView debugging) installed on the device adb sees
// (ANDROID_SERIAL), the homeserver reachable from both, and two accounts. It
// clears the app's data first. What the browser sends the gateway is caught,
// checked and given to the app by the debug receiver; with
// ANDROID_TEST_GATEWAY=1 (a build with Firebase, Google Play services on the
// device) it goes through the real gateway and Firebase instead.
// ANDROID_TEST_SCREENSHOTS names a directory for captures.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { _android as android, chromium } from 'playwright-core';
import { device, signInPrompt } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const base = process.env.BACKEND_TEST_URL;
if (!homeserver || accounts.length < 2 || !process.env.PW_WS || !base) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, PW_WS and BACKEND_TEST_URL are not all set'
  );
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const realGateway = process.env.ANDROID_TEST_GATEWAY === '1';
const GATEWAY = 'https://push.dirac.chat/_matrix/push/v1/notify';
const PATIENCE = 90_000;

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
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
const capture = (name) => {
  if (!shots) return;
  shell('screencap -p /sdcard/dirac-verification.png');
  adb('pull', '/sdcard/dirac-verification.png', `${shots}/${name}.png`);
};
const passed = (label) => console.log(label);

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');
const browser = await chromium.connect(process.env.PW_WS);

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
  // Attached early, it is the blank page the app's own replaces.
  await page.waitForFunction(
    () => window.location.href !== 'about:blank' && document.readyState === 'complete',
    null,
    { timeout: PATIENCE }
  );
  return page;
};

/**
 * Sends the backend of the phone requests of its own, one after another:
 * each is `[account, method, params]`, the account `begun` the one that the
 * first began to sign in. Resolves with the answers.
 */
const ask = (page, steps) =>
  page.evaluate(async (requests) => {
    const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
    return new Promise((resolve, reject) => {
      const answers = [];
      let connection;
      const next = () => {
        const request = requests[answers.length];
        if (!request) {
          resolve(answers);
          return undefined;
        }
        const [account, method, params] = request;
        return invoke('plugin:dirac-host-tauri|send', {
          connection,
          messages: [
            {
              t: 'req',
              id: answers.length + 1,
              ...(account ? { account: account === 'begun' ? answers[0].account : account } : {}),
              method,
              params,
            },
          ],
        });
      };
      const channel = transformCallback((batch) => {
        const list = Array.isArray(batch) ? batch : batch?.message ?? [];
        [].concat(list).forEach((down) => {
          if (down?.t !== 'res' || down.id !== answers.length + 1) return;
          if (!down.ok) {
            reject(new Error(`${requests[answers.length][1]}: ${down.error?.code}`));
            return;
          }
          answers.push(down.result ?? {});
          next();
        });
      });
      setTimeout(() => reject(new Error('the phone gave no answer in 90 s')), 90_000);
      invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` })
        .then((number) => {
          connection = number;
          return next();
        })
        .catch(reject);
    });
  }, steps);

/** Signs `account` in on the phone, as its login screen does. */
const signIn = async (page, { user, password }) => {
  const answers = await ask(page, [
    [null, 'accounts.beginLogin', {}],
    ['begun', 'auth.discover', { server: homeserver }],
    ['begun', 'auth.loginPassword', { server: homeserver, user, password }],
  ]);
  return answers[2].account ?? answers[0].account;
};

/** Ends the app's process the way Android does for an app in the background. */
const close = async () => {
  shell('input keyevent KEYCODE_HOME');
  await until('the process to end', async () => {
    shell(`am kill ${pkg}`);
    return !pid();
  });
};
const openFromLauncher = () => shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);

/** Dirac's notifications of a new sign-in that Android lists now. */
const signInRecords = () =>
  shell('dumpsys notification --noredact')
    .split(/\n(?=\s*NotificationRecord\()/)
    .filter((record) => record.includes(`pkg=${pkg}`) && record.includes('channel=sign_ins'));

/** All of Dirac's notifications Android lists now, by channel. */
const allChannels = () =>
  shell('dumpsys notification --noredact')
    .split(/\n(?=\s*NotificationRecord\()/)
    .filter((record) => record.includes(`pkg=${pkg}`))
    .map((record) => /channel=(\w+)/.exec(record)?.[1]);

/** Taps the notification that says `text` in the shade. */
const tapInShade = (text, name) =>
  until('the notification in the shade', async () => {
    shell('input keyevent KEYCODE_WAKEUP');
    shell('wm dismiss-keyguard');
    shell('cmd statusbar collapse');
    shell('cmd statusbar expand-notifications');
    await sleep(1_000);
    shell('uiautomator dump /sdcard/dirac-ui.xml');
    const node = shell('cat /sdcard/dirac-ui.xml')
      .split('<node ')
      .find((n) => new RegExp(` text="[^"]*${text}[^"]*"`).test(n));
    const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!bounds) return false;
    capture(name);
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    shell(`input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
    return true;
  });

/** What the browsers asked the push gateway. */
const wakes = [];

/** A browser that signs in to `account`: a new device, at its prompt. */
const newSignIn = async ({ user, password }) => {
  const context = await browser.newContext();
  // The requests of a shared worker do not reach the routes below.
  await context.addInitScript(() => {
    delete window.SharedWorker;
  });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  if (!realGateway) {
    await context.route(GATEWAY, async (route) => {
      const headers = await route.request().allHeaders();
      wakes.push({
        type: headers['content-type'],
        referer: headers.referer,
        body: JSON.parse(route.request().postData()),
      });
      return route.fulfill({ json: { rejected: [] } });
    });
  }
  const page = await context.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await signInPrompt(page).waitFor({ timeout: PATIENCE });
  return page;
};
const inPhase = (page, phase) =>
  page.locator(`[data-testid="verification-dialog"][data-phase="${phase}"]`);
const requestIn = async (page) => {
  const asking = signInPrompt(page).getByRole('button', { name: 'Use Another Device' });
  await asking.click({ timeout: PATIENCE });
  await inPhase(page, 'requested').waitFor({ timeout: PATIENCE });
};
const press = (page, name) =>
  page
    .getByTestId('verification-dialog')
    .getByRole('button', { name, exact: true })
    .click({ timeout: PATIENCE });

/** The phone accepts, both compare the emoji, and both are done. */
const verify = async (phonePage, other, name) => {
  await press(phonePage, 'Accept');
  for (const page of [phonePage, other]) {
    // Where both could scan a code, the step asks how to verify first.
    const compare = inPhase(page, 'compare');
    const emoji = inPhase(page, 'ready').getByTestId('verification-emoji');
    await compare.or(emoji).first().waitFor({ timeout: PATIENCE });
    // The other side may have chosen meanwhile, which takes the choice away.
    if (await emoji.isVisible()) {
      await Promise.any([
        emoji.click({ timeout: PATIENCE }),
        compare.waitFor({ timeout: PATIENCE }),
      ]);
    }
  }
  const emojis = (page) => page.getByTestId('verification-emojis').innerText({ timeout: PATIENCE });
  assert.equal(await emojis(phonePage), await emojis(other), 'both show the same emoji');
  capture(`${name}-emoji`);
  await press(other, 'They Match');
  await press(phonePage, 'They Match');
  await inPhase(phonePage, 'done').waitFor({ timeout: PATIENCE });
  await inPhase(other, 'done').waitFor({ timeout: PATIENCE });
  capture(`${name}-done`);
  await press(phonePage, 'Done');
  await inPhase(phonePage, 'done').waitFor({ state: 'detached', timeout: PATIENCE });
};

const activeAccount = (page) =>
  page.locator('[data-testid="account-group"][data-active="true"]').getAttribute('data-account');

/** Answers what a fresh install asks once, before the rooms show. */
const clearPrompts = async (page) => {
  const media = page.getByText('Load media automatically on mobile data?');
  const asked = await media.waitFor({ timeout: 10_000 }).then(
    () => true,
    () => false
  );
  if (!asked) return;
  await page.getByRole('button', { name: 'Always', exact: true }).click({ timeout: PATIENCE });
  await media.waitFor({ state: 'hidden', timeout: PATIENCE });
};

/** A push as the gateway makes it, given to the phone. */
const push = (tag) => {
  const answer = shell(
    `am broadcast --include-stopped-packages -n ${pkg}/chat.dirac.DiracDebugPushReceiver` +
      ` -a chat.dirac.DEBUG_PUSH --es tag '${tag}' --es wake verification` +
      ' --ez high_priority true'
  );
  assert.match(answer, /result=-1/, 'the app recorded the push');
};

/**
 * The push the browser asked for, checked, and given to the phone; with
 * `ended`, the one it asks for once the request ended, which can wait.
 */
const deliver = async (asked, tag, ended = false) => {
  if (realGateway) return;
  const wake = await until('the browser to ask the gateway', async () => wakes[asked]);
  // A type a browser sends without asking the gateway first, and no referrer.
  assert.match(wake.type, /^text\/plain/);
  assert.equal(wake.referer, undefined);
  const { devices, ...rest } = wake.body.notification;
  assert.deepEqual(
    rest,
    { wake: 'verification', ...(ended ? { prio: 'low' } : {}) },
    'the push says nothing but to look'
  );
  assert.deepEqual(
    devices.map((one) => [one.app_id, one.data]),
    [[pkg, { tag }]]
  );
  push(devices[0].data.tag);
};

const [mine, second] = await Promise.all(
  accounts.slice(0, 2).map((account) => device(homeserver, account))
);
const pusherOf = async (who) =>
  (await who.get('/pushers')).pushers.find(
    (pusher) => pusher.app_id === pkg && pusher.data?.url === GATEWAY && pusher.data?.tag
  );

const run = async () => {
  shell(`pm clear ${pkg}`);
  if (Number(shell('getprop ro.build.version.sdk')) >= 33) {
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  }
  shell(`am start -n ${pkg}/.MainActivity`);
  let page = await attach();

  // The phone is the first device of both accounts, and verified.
  for (const [account, who] of [
    [accounts[0], mine],
    [accounts[1], second],
  ]) {
    assert.equal(await signIn(page, account), who.userId);
    // Refused until the account has its identity, moments after it signs in.
    await until('recovery to be set up', async () =>
      ask(page, [[who.userId, 'crypto.enableRecovery', {}]])
    );
  }
  await page.reload();
  await clearPrompts(page);
  // A build without Firebase has no token of its own: any will do, for what
  // the debug receiver brings.
  const pusher = await until('the pusher of the first account', () => pusherOf(mine), 30_000).catch(
    async (error) => {
      if (realGateway) throw error;
      await ask(page, [
        [
          null,
          'push.setToken',
          { platform: 'fcm', appId: pkg, token: randomUUID(), gateway: GATEWAY },
        ],
      ]);
      await page.reload();
      return until('the pusher of the first account', () => pusherOf(mine));
    }
  );
  await until('the pusher of the second account', () => pusherOf(second));

  // Asked while the app is closed, with no push: the request is there once
  // the app opens, over whatever it opens on.
  const open = await activeAccount(page);
  const [openAccount, otherAccount] =
    open === mine.userId ? [accounts[0], accounts[1]] : [accounts[1], accounts[0]];
  const otherUser = open === mine.userId ? second : mine;
  const otherTag = open === mine.userId ? (await pusherOf(second)).data.tag : pusher.data.tag;
  await close();
  const first = await newSignIn(openAccount);
  await requestIn(first);
  assert.equal(pid(), '', 'the app is still closed');
  openFromLauncher();
  page = await attach();
  await inPhase(page, 'requested').waitFor({ timeout: PATIENCE });
  capture('closed-opened');
  await verify(page, first, 'closed');
  await first.context().close();
  passed('app closed, then opened: the request is there, and both are verified');

  // Pushes nobody's request is behind, as one who learned the phone's token
  // could have them sent: the phone looks, finds nothing and shows nothing.
  // While it looks, Android lists the app's silent background notice.
  if (!realGateway) {
    await close();
    const shown = new Set();
    for (const tag of [otherTag, 'a-guessed-tag', otherTag]) {
      push(tag);
      for (let i = 0; i < 12; i += 1) {
        allChannels().forEach((channel) => shown.add(channel));
        // eslint-disable-next-line no-await-in-loop
        await sleep(1_000);
      }
    }
    shown.delete('background');
    assert.deepEqual([...shown], [], 'a push with no request behind it showed something');
    passed('a push with no request behind it: nothing shows');
  }

  // The other account's new device asks. The push finds the app closed and
  // shows the notification; a tap starts the app in that account's request.
  await close();
  const asked = wakes.length;
  const next = await newSignIn(otherAccount);
  await requestIn(next);
  await deliver(asked, otherTag);
  const record = await until('the notification', async () => signInRecords()[0]);
  assert.match(record, /New sign-in to verify/);
  assert.match(record, /signed in to your account/);
  passed('app closed: the notification of the new sign-in shows');
  await tapInShade('New sign-in to verify', 'notification');
  page = await attach();
  await inPhase(page, 'requested').waitFor({ timeout: PATIENCE });
  assert.equal(await activeAccount(page), otherUser.userId, 'the tap opens the asked account');
  capture('tapped');
  await verify(page, next, 'tapped');
  await until('the notification to go', async () => signInRecords().length === 0);
  await next.context().close();
  passed('tap with the app closed: opens the request in its account, and both are verified');

  // The same with the app in the background, where the phone
  // declines.
  shell('input keyevent KEYCODE_HOME');
  await sleep(3_000);
  assert.ok(pid(), 'the app runs in the background');
  const askedAgain = wakes.length;
  const last = await newSignIn(otherAccount);
  await requestIn(last);
  await deliver(askedAgain, otherTag);
  await until('the notification in the background', async () => signInRecords()[0]);
  await tapInShade('New sign-in to verify', 'notification-background');
  await inPhase(page, 'requested').waitFor({ timeout: PATIENCE });
  passed('tap with the app in the background: brings the request up');
  await last.context().close();
  await press(page, 'Decline');
  await inPhase(page, 'requested').waitFor({ state: 'detached', timeout: PATIENCE });
  await until('the notification to go', async () => signInRecords().length === 0);
  passed('declined: the notification is gone');

  // The phone was told, its app ended since, and the request is given up:
  // the phone is woken once more, and the notification goes by itself.
  await close();
  const askedThen = wakes.length;
  const gone = await newSignIn(otherAccount);
  await requestIn(gone);
  await deliver(askedThen, otherTag);
  await until('the notification', async () => signInRecords()[0]);
  await close();
  assert.equal(signInRecords().length, 1, 'the notification stays while the app is closed');
  await press(gone, 'Cancel');
  await deliver(askedThen + 1, otherTag, true);
  await until('the notification to go', async () => signInRecords().length === 0, 60_000);
  await gone.context().close();
  passed('given up with the app closed: the notification goes by itself');
};

try {
  await run();
  console.log('android verification: ok');
} catch (error) {
  capture('failed');
  if (shots) {
    await Promise.all(
      browser
        .contexts()
        .flatMap((context) => context.pages())
        .map((page, i) => page.screenshot({ path: `${shots}/failed-browser-${i}.png` }))
    ).catch(() => undefined);
  }
  console.log(
    adb('logcat', '-d', '-t', '4000')
      .split('\n')
      .filter((line) =>
        /a push was handled|DiracPush|verification|notification was not/i.test(line)
      )
      .slice(-30)
      .join('\n')
      .replaceAll(new URL(homeserver).host, '<homeserver>')
  );
  throw error;
} finally {
  await Promise.all(
    [mine, second].map(async (who) => {
      const { pushers } = await who.get('/pushers').catch(() => ({ pushers: [] }));
      await Promise.all(
        pushers
          .filter((one) => one.app_id === pkg)
          .map((one) =>
            who
              .post('/pushers/set', { app_id: pkg, pushkey: one.pushkey, kind: null })
              .catch(() => undefined)
          )
      );
    })
  );
  await browser.close().catch(() => undefined);
  await phone.close().catch(() => undefined);
}
