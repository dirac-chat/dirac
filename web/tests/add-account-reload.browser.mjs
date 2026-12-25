// Add Account never signs out an account that was signed in before it:
// whatever the user does in the dialog (Cancel, Back, a reload, a second
// tab, signing in to the account that is open already, or another one) and
// whenever the page is reloaded after, the account signed in first is still
// signed in, with the same device, after every reload. No page shows a
// sign-out of it. It needs a homeserver and four accounts; see the README.
// `RELOAD_ONLY` names the cases to run, comma-separated; all by default.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually } from './support/homeserver.mjs';
import { holdRequests } from './support/matrixProxy.mjs';
import { ssoGate } from './support/ssoGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** How long a page is watched after a reload for a sign-out to show. */
const WATCH_MS = 6000;
/** How long the test homeserver's proxy holds a login's answer. */
const HOLD_MS = 4000;
const scrubbed = (text) => String(text).replace(/loginToken=[^&#\s]*/g, 'loginToken=(hidden)');

const holds = new Map();
const heldAnswers = new Map();
const gate = await ssoGate(homeserver, accounts[2], {
  holdLogin: (user) => heldAnswers.get(user)?.() ?? holds.get(user),
});

const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`);

const config = (servers) => ({
  defaultHomeserver: 0,
  homeserverList: servers,
  allowCustomHomeservers: false,
  hashRouter: { enabled: true, basename: '/' },
});

const watch = (page, lines) => {
  page.on('pageerror', (error) => lines.push(`pageerror: ${error.message}`));
  page.on('console', (message) => lines.push(scrubbed(`${message.type()}: ${message.text()}`)));
  // Prompts to verify a new device are not what this suite is about.
  page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);
  return page;
};

const newContext = async (lines) => {
  const context = await browser.newContext();
  const json = config([homeserver, gate.url]);
  if (browserName === 'webkit') {
    await context.addInitScript((testConfig) => {
      const fetchFromNetwork = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.origin === location.origin && url.pathname === '/config.json') {
          return Promise.resolve(Response.json(testConfig));
        }
        return fetchFromNetwork(input, init);
      };
    }, json);
  } else {
    await context.route('**/config.json', (route) => route.fulfill({ json }));
  }
  const page = watch(await context.newPage(), lines);
  return { context, page };
};

const deviceIds = async (who) => (await who.get('/devices')).devices.map((d) => d.device_id);

/** Signs in on the login page, and returns the device the app made. */
const firstLogin = async (page, account, who) => {
  const before = await deviceIds(who);
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(account.user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
  const made = (await deviceIds(who)).filter((id) => !before.includes(id));
  assert.equal(made.length, 1, `the first sign-in made ${made.length} devices`);
  return made[0];
};

const openAddAccount = async (page) => {
  await page.evaluate(() => {
    const [path, query = ''] = window.location.hash.slice(1).split('?');
    const params = new URLSearchParams(query);
    params.set('addAccount', '1');
    window.location.hash = `${path}?${params}`;
  });
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  return dialog;
};

/** Points the dialog at the proxy that can hold a login's answer. */
const pickGate = async (page, dialog) => {
  await dialog.locator('button[aria-pressed]').first().click(PATIENCE);
  await page.locator(`[data-server="${gate.url}"]`).click(PATIENCE);
  await page.waitForFunction(
    (picked) =>
      new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('addAccountServer') ===
      picked,
    gate.url,
    PATIENCE
  );
  await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
};

const signIn = async (dialog, { user, password }) => {
  await dialog.locator('input[name="usernameInput"]').fill(user);
  await dialog.locator('input[name="passwordInput"]').fill(password);
  await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
};

const cancel = async (page) => {
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
};

/**
 * Cancel while a sign-in is on its way: its overlay covers the dialog's
 * buttons, and Escape gives the attempt up as Cancel does.
 */
const cancelInFlight = async (page) => {
  await page.keyboard.press('Escape');
  await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
};

/** The dialog's notice that the account was signed in already, if it shows. */
const dismissNotice = async (page) => {
  const notice = page.getByTestId('already-signed-in-notice');
  await notice.waitFor(PATIENCE);
  await notice.getByRole('button', { name: 'OK' }).click();
};

/**
 * That the first account is signed in on `page` as it was: no sign-out or
 * ended session shows for a while, its room is listed, and the homeserver
 * still has its device.
 */
const stillSignedIn = async (page, first, what, { shown = true } = {}) => {
  const deadline = Date.now() + WATCH_MS;
  while (Date.now() < deadline) {
    for (const id of ['teardown-unfinished', 'session-ended']) {
      // eslint-disable-next-line no-await-in-loop
      const shown = await page.getByTestId(id).count();
      if (shown > 0) {
        // eslint-disable-next-line no-await-in-loop
        const text = await page.getByTestId(id).first().innerText();
        throw new Error(`${what}: "${text}"`);
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(200);
  }
  if (shown) {
    await row(page, first.room)
      .waitFor({ timeout: 30_000 })
      .catch(() => {
        throw new Error(`${what}: the first account's room is not listed`);
      });
  }
  assert.ok(
    (await deviceIds(first.who)).includes(first.deviceId),
    `${what}: the first account's device was signed out on the homeserver`
  );
};

const reloadAndCheck = async (page, first, what, options) => {
  await page.reload();
  await stillSignedIn(page, first, `after reloading (${what})`, options);
};

/** The devices the homeserver has for `who` settle at `count`. */
const settlesAt = (who, count, what) =>
  eventually(async () => (await deviceIds(who)).length === count, { timeout: 45_000 }).catch(
    async () => {
      throw new Error(`${what}: ${(await deviceIds(who)).length} devices, not ${count}`);
    }
  );

const cases = {
  /** Reloads alone. */
  reloads: async (page, first) => {
    for (let i = 1; i <= 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reloadAndCheck(page, first, `reload ${i}`);
    }
  },

  /** Reloads while the app is still starting, at intervals short and long. */
  rapidReloads: async (page, first) => {
    for (const wait of [150, 400, 800, 1500, 250, 3000, 100, 600, 2000, 50]) {
      // eslint-disable-next-line no-await-in-loop
      await page.reload({ waitUntil: 'commit' }).catch((error) => {
        // Firefox tells the reload before, which this one cut off.
        if (!String(error).includes('NS_BINDING_ABORTED')) throw error;
      });
      // eslint-disable-next-line no-await-in-loop
      await sleep(wait);
    }
    await stillSignedIn(page, first, 'reloads while starting');
    await reloadAndCheck(page, first, 'once settled');
  },

  /** The dialog opened and left by Cancel, Back and Escape. */
  leftOpen: async (page, first) => {
    await openAddAccount(page);
    await cancel(page);
    await reloadAndCheck(page, first, 'Cancel');
    await openAddAccount(page);
    await page.goBack({ waitUntil: 'commit' });
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    await reloadAndCheck(page, first, 'Back');
    await openAddAccount(page);
    await page.keyboard.press('Escape');
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    await reloadAndCheck(page, first, 'Escape');
  },

  /** A reload with the dialog open, which opens it again; then Cancel. */
  reloadOpen: async (page, first, { second }) => {
    const dialog = await openAddAccount(page);
    await dialog.locator('input[name="usernameInput"]').fill(second.user);
    await page.reload();
    await page.getByTestId('add-account').locator('input[name="usernameInput"]').waitFor(PATIENCE);
    await stillSignedIn(page, first, 'reloaded with the dialog open');
    await page.reload();
    await page.getByTestId('add-account').locator('input[name="usernameInput"]').waitFor(PATIENCE);
    await cancel(page);
    await reloadAndCheck(page, first, 'Cancel after reloads');
  },

  /** Signing in to the account that is open already, to the end. */
  sameDone: async (page, first) => {
    const dialog = await openAddAccount(page);
    await signIn(dialog, first);
    await dismissNotice(page);
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    await settlesAt(first.who, first.devices, 'the second session of the same account');
    await reloadAndCheck(page, first, 'signed in to the same account');
    await reloadAndCheck(page, first, 'again');
  },

  /** Signing in to the open account again, canceled while its answer is on its way. */
  sameCancelInFlight: async (page, first) => {
    const dialog = await openAddAccount(page);
    await pickGate(page, dialog);
    holds.set(first.user, HOLD_MS);
    await signIn(dialog, first);
    await sleep(800);
    await cancelInFlight(page);
    await sleep(HOLD_MS + 2000);
    await stillSignedIn(page, first, 'canceled');
    await settlesAt(first.who, first.devices, 'the canceled session of the same account');
    await reloadAndCheck(page, first, 'canceled sign-in to the same account');
    await reloadAndCheck(page, first, 'again');
  },

  /** The same, left by Back. */
  sameBackInFlight: async (page, first) => {
    const dialog = await openAddAccount(page);
    await pickGate(page, dialog);
    holds.set(first.user, HOLD_MS);
    await signIn(dialog, first);
    await sleep(800);
    await page.goBack({ waitUntil: 'commit' });
    await sleep(HOLD_MS + 2000);
    await stillSignedIn(page, first, 'left by Back');
    await reloadAndCheck(page, first, 'Back from a sign-in to the same account');
    await reloadAndCheck(page, first, 'again');
  },

  /** The same, the page reloaded while the answer is on its way. */
  sameReloadInFlight: async (page, first) => {
    const dialog = await openAddAccount(page);
    await pickGate(page, dialog);
    holds.set(first.user, HOLD_MS);
    await signIn(dialog, first);
    await sleep(800);
    await page.reload();
    await stillSignedIn(page, first, 'reloaded during a sign-in to the same account');
    await sleep(HOLD_MS);
    await reloadAndCheck(page, first, 'after the sign-in to the same account ended');
    // The dialog the reload opened again, closed.
    if (await page.getByTestId('add-account').count()) await cancel(page);
    await reloadAndCheck(page, first, 'again');
  },

  /** Another account, canceled while its answer is on its way. */
  otherCancelInFlight: async (page, first, { second }) => {
    const them = await device(homeserver, second);
    const before = (await deviceIds(them)).length;
    const dialog = await openAddAccount(page);
    await pickGate(page, dialog);
    let held = false;
    const answer = holdRequests();
    heldAnswers.set(second.user, () => {
      held = true;
      return answer.pending;
    });
    try {
      await signIn(dialog, second);
      // The homeserver made the device and the app still awaits its answer.
      await eventually(() => held, PATIENCE);
      await cancelInFlight(page);
    } finally {
      answer.release();
      heldAnswers.delete(second.user);
    }
    await sleep(HOLD_MS + 2000);
    await stillSignedIn(page, first, 'another account canceled');
    await settlesAt(them, before, 'the canceled session of another account');
    await reloadAndCheck(page, first, 'canceled sign-in of another account');
    await reloadAndCheck(page, first, 'again');
  },

  /** Another account, the page reloaded while its answer is on its way. */
  otherReloadInFlight: async (page, first, { second }) => {
    const dialog = await openAddAccount(page);
    await pickGate(page, dialog);
    holds.set(second.user, HOLD_MS);
    await signIn(dialog, second);
    await sleep(800);
    await page.reload();
    await stillSignedIn(page, first, 'reloaded during a sign-in of another account');
    await sleep(HOLD_MS + 2000);
    await reloadAndCheck(page, first, 'after the sign-in of another account ended');
    if (await page.getByTestId('add-account').count()) await cancel(page);
    await reloadAndCheck(page, first, 'again');
  },

  /** Another account signed in to the end, then reloads. */
  otherDone: async (page, first, { second }) => {
    const them = await device(homeserver, second);
    const theirs = await them.createRoom({ name: 'Second account', preset: 'public_chat' });
    const dialog = await openAddAccount(page);
    await signIn(dialog, second);
    await row(page, theirs).waitFor(PATIENCE);
    // The account added is the one shown now.
    await reloadAndCheck(page, first, 'another account added', { shown: false });
    await reloadAndCheck(page, first, 'again', { shown: false });
  },

  /**
   * Two tabs: the second signs in to the open account again while the
   * first reloads, then cancels; both reload.
   */
  twoTabs: async (page, first, { context, lines }) => {
    const other = watch(await context.newPage(), lines);
    await other.goto(`${base}/#/home/`);
    await row(other, first.room).waitFor(PATIENCE);
    const dialog = await openAddAccount(other);
    await pickGate(other, dialog);
    holds.set(first.user, HOLD_MS);
    await signIn(dialog, first);
    await sleep(500);
    await page.reload();
    await sleep(500);
    await cancelInFlight(other);
    await sleep(HOLD_MS + 2000);
    await stillSignedIn(page, first, 'first tab');
    await stillSignedIn(other, first, 'second tab');
    await reloadAndCheck(other, first, 'second tab');
    await reloadAndCheck(page, first, 'first tab');
    await other.close();
  },

  /** A canceled sign-in of another account, then the page closed and opened again. */
  closedAndOpened: async (page, first, { second, context, lines }) => {
    const dialog = await openAddAccount(page);
    await pickGate(page, dialog);
    holds.set(second.user, HOLD_MS);
    await signIn(dialog, second);
    await sleep(800);
    await cancelInFlight(page);
    await page.close();
    await sleep(HOLD_MS + 2000);
    const again = watch(await context.newPage(), lines);
    await again.goto(`${base}/#/home/`);
    await stillSignedIn(again, first, 'opened again');
    await reloadAndCheck(again, first, 'opened again');
  },
};

const only = process.env.RELOAD_ONLY?.split(',');
const [firstAccount, second] = accounts;
const failures = [];
try {
  for (const [name, runCase] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    const lines = [];
    // eslint-disable-next-line no-await-in-loop
    const { context, page } = await newContext(lines);
    try {
      const who = await device(homeserver, firstAccount);
      const room = await who.createRoom({ name: `Kept ${name}`, preset: 'public_chat' });
      const deviceId = await firstLogin(page, firstAccount, who);
      await row(page, room).waitFor(PATIENCE);
      const devices = (await deviceIds(who)).length;
      const first = { ...firstAccount, who, room, deviceId, devices };
      await runCase(page, first, { second, context, lines });
      console.log(`passed: ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAILED: ${name}: ${error.message}`);
      const open = context.pages().find((p) => !p.isClosed());
      if (open) {
        const text = await open.evaluate(() => document.body.innerText).catch(() => '');
        console.error(`PAGE: ${scrubbed(text.slice(0, 600))}`);
        if (process.env.RELOAD_SHOTS) {
          await open
            .screenshot({ path: `${process.env.RELOAD_SHOTS}/${name}.png` })
            .catch(() => undefined);
        }
      }
      console.error(
        `CONSOLE: ${lines
          .filter((line) => !line.includes('externalized'))
          .slice(-40)
          .join(' | ')}`
      );
    } finally {
      holds.clear();
      await context.close();
    }
  }
} finally {
  gate.close();
  await browser.close();
}
if (failures.length > 0) {
  console.error(`failed: ${failures.join(', ')}`);
  process.exit(1);
}
console.log(JSON.stringify({ browser: browserName, cases: only ?? Object.keys(cases) }));
