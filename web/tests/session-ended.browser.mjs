// A session that cannot be used any more is never signed out of the device
// by the app on its own: it waits for the user's press. Three causes, each
// with one account signed in through a proxy in front of the homeserver
// (`support/tokenGate.mjs`): the stored session cannot be read at start, the
// homeserver refuses the access token (as for a device signed out
// elsewhere), and the access token ran out and the refresh token is refused.
// In each, the page says so and waits; 30 seconds on and after a reload,
// the account's stores and its stored session are still on the device, the
// homeserver was never asked to end the session, and once the cause is gone
// the account opens again as it was. It needs a homeserver and one account;
// see the README. `SESSION_ENDED_ONLY` names the cases to run.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device } from './support/homeserver.mjs';
import { tokenGate } from './support/tokenGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** How long the page is left alone with the ended session. */
const LEFT_ALONE_MS = Number(process.env.SESSION_ENDED_WAIT_MS ?? 30_000);

const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`);

const newContext = async (server, lines) => {
  const context = await browser.newContext();
  const json = {
    defaultHomeserver: 0,
    homeserverList: [server],
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  };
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
  const page = await context.newPage();
  page.on('pageerror', (error) => lines.push(`pageerror: ${error.message}`));
  page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  await page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);
  return { context, page };
};

const deviceIds = async (who) => (await who.get('/devices')).devices.map((d) => d.device_id);

const signIn = async (page, account) => {
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(account.user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
};

/**
 * What this device keeps of `userId`: its slot, its stored session as
 * stored, and the names of its stores.
 */
const kept = (page, userId, knownSlot) =>
  page.evaluate(
    async ([wanted, slotGiven]) => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('dirac-app');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const entries = await new Promise((resolve, reject) => {
        const store = db.transaction('values').objectStore('values');
        const keys = store.getAllKeys();
        const values = store.getAll();
        values.onsuccess = () => resolve(keys.result.map((key, i) => [key, values.result[i]]));
        values.onerror = () => reject(values.error);
      });
      db.close();
      const session = entries.find(([key, value]) =>
        slotGiven
          ? key === `session/${slotGiven}`
          : String(key).startsWith('session/') && String(value).includes(JSON.stringify(wanted))
      );
      const registry = entries.find(([key]) => key === 'registry')?.[1];
      if (!session) return { registry, stores: [] };
      const slot = String(session[0]).slice('session/'.length);
      const names = ((await indexedDB.databases()) ?? []).map((d) => d.name ?? '');
      return {
        slot,
        session: session[1],
        registry,
        stores: names.filter((name) => name.startsWith(`dirac-${slot}`)).sort(),
      };
    },
    [userId, knownSlot]
  );

/** Writes `value` as the stored session of `slot`, with no app running. */
const writeSession = async (context, slot, value) => {
  const page = await context.newPage();
  await page.goto(`${base}/config.json`);
  await page.evaluate(
    async ([key, stored]) => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('dirac-app');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('values', 'readwrite');
        transaction.objectStore('values').put(stored, key);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
      db.close();
    },
    [`session/${slot}`, value]
  );
  await page.close();
};

/**
 * That the page shows the session as ended and waits, and that, left alone
 * for `LEFT_ALONE_MS` and after a reload, nothing of the account went.
 */
const waitsForTheUser = async (page, userId, before, what) => {
  const ended = page.getByTestId('session-ended');
  await ended.waitFor(PATIENCE);
  await ended.getByText(/ has (ended|expired)\. Log in again to continue\.$/).waitFor(PATIENCE);
  const deadline = Date.now() + LEFT_ALONE_MS;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await page.getByTestId('teardown-unfinished').count(), 0, `${what}: signing out`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
  await ended.waitFor({ timeout: 1000 });
  assert.ok(
    await ended.getByRole('button', { name: 'Log in again' }).isEnabled(),
    `${what}: the button is not there to press`
  );
  const check = async (when) => {
    const now = await kept(page, userId, before.slot);
    assert.equal(now.slot, before.slot, `${what} ${when}: the account's slot`);
    assert.equal(now.session, before.session, `${what} ${when}: the stored session changed`);
    assert.deepEqual(now.stores, before.stores, `${what} ${when}: stores went`);
    assert.ok(String(now.registry).includes(before.slot), `${what} ${when}: not listed`);
  };
  await check('left alone');
  await page.reload();
  await ended.waitFor(PATIENCE);
  await sleep(5000);
  assert.equal(await page.getByTestId('teardown-unfinished').count(), 0, `${what}: signing out`);
  await check('after a reload');
};

const cases = {
  /** The stored session cannot be read when the app starts. */
  restoreFails: async ({ context, page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const before = await kept(page, who.userId);
    assert.ok(before.slot && before.stores.length > 0, 'nothing stored to keep');
    // With the app closed, the record of its session made unreadable.
    await page.goto(`${base}/config.json`);
    await sleep(3000);
    await writeSession(context, before.slot, '{"not a session');
    await page.goto(`${base}/#/home/`);
    await waitsForTheUser(
      page,
      who.userId,
      { ...before, session: '{"not a session' },
      'unreadable'
    );
    // As it was: the account opens again.
    await page.goto(`${base}/config.json`);
    await sleep(3000);
    await writeSession(context, before.slot, before.session);
    await page.goto(`${base}/#/home/`);
    await row(page, room).waitFor(PATIENCE);
    assert.equal(gate.seen.filter((s) => /\/logout(\/all)?$/.test(s)).length, 0);
  },

  /** The homeserver refuses the access token. */
  tokenRefused: async ({ page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const before = await kept(page, who.userId);
    gate.mode = 'refuseToken';
    await waitsForTheUser(page, who.userId, before, 'refused');
    assert.equal(gate.seen.filter((s) => /\/logout(\/all)?$/.test(s)).length, 0, 'logged out');
    gate.mode = 'pass';
    await page.reload();
    await row(page, room).waitFor(PATIENCE);
  },

  /** The access token ran out and the refresh token is refused. */
  refreshRefused: async ({ page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const before = await kept(page, who.userId);
    assert.ok(String(before.session).includes('"refresh_token":"'), 'no refresh token');
    gate.mode = 'refuseRefresh';
    await waitsForTheUser(page, who.userId, before, 'refresh refused');
    assert.ok(
      gate.seen.some((s) => /^POST .*\/refresh$/.test(s)),
      'no refresh was tried'
    );
    assert.equal(gate.seen.filter((s) => /\/logout(\/all)?$/.test(s)).length, 0, 'logged out');
    gate.mode = 'pass';
    await page.reload();
    await row(page, room).waitFor(PATIENCE);
  },
};

const only = process.env.SESSION_ENDED_ONLY?.split(',');
const failures = [];
try {
  for (const [name, runCase] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    const lines = [];
    // eslint-disable-next-line no-await-in-loop
    const gate = await tokenGate(homeserver, { refreshTokens: name === 'refreshRefused' });
    // eslint-disable-next-line no-await-in-loop
    const { context, page } = await newContext(gate.url, lines);
    try {
      const account = accounts[0];
      const who = await device(homeserver, account);
      const room = await who.createRoom({ name: `Waits ${name}`, preset: 'public_chat' });
      const devicesBefore = await deviceIds(who);
      await runCase({ context, page, gate, account, who, room });
      // The app's device was never ended on the homeserver.
      const now = await deviceIds(who);
      assert.equal(now.length, devicesBefore.length + 1, 'the app signed its device out');
      console.log(`passed: ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAILED: ${name}: ${error.message}`);
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      console.error(`PAGE: ${text.slice(0, 600)}`);
      console.error(`URL: ${page.url()}`);
      console.error(`SEEN: ${gate.seen.slice(-15).join(' | ')}`);
      if (process.env.RELOAD_SHOTS) {
        await page
          .screenshot({ path: `${process.env.RELOAD_SHOTS}/session-ended-${name}.png` })
          .catch(() => undefined);
      }
      console.error(`CONSOLE: ${lines.slice(-30).join(' | ')}`);
    } finally {
      gate.close();
      await context.close();
    }
  }
} finally {
  await browser.close();
}
if (failures.length > 0) {
  console.error(`failed: ${failures.join(', ')}`);
  process.exit(1);
}
console.log(JSON.stringify({ browser: browserName, cases: only ?? Object.keys(cases) }));
