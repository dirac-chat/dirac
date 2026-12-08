// Add Account in the real app, against a real homeserver: signing in a
// further account while one is open. The dialog opens over the page of the
// open account, which stays as it is under it. Cancel, Back, Escape, a wrong
// password and a reload in the middle leave that account and its page as
// they were; a second account of the same homeserver, of another homeserver
// (`DIRAC_TEST_OTHER_HOMESERVER`, optional) and one through single sign-on
// in the browser open at their Home, each asked to verify its device;
// signing in to an account that is signed in already goes to it and says
// so. Then what must never sign anyone in: a login token in an address the
// app did not send out for it, a single sign-on the user left before it came
// back, a login canceled while the homeserver's answer is on its way (and
// its device on the homeserver is signed out again), and a Cancel in one tab
// while another tab signs in. Going elsewhere while the new account gets its
// rooms keeps the user there, and an account the list names late still
// opens. No login token is left anywhere the browser
// keeps things. It needs a homeserver and four accounts; see the README.
// `ADD_ACCOUNT_SCREENSHOTS` names a directory for pictures of the dialog at
// desktop and phone width, light and dark.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually } from './support/homeserver.mjs';
import { ssoGate } from './support/ssoGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const otherHomeserver = process.env.DIRAC_TEST_OTHER_HOMESERVER;
const otherAccounts = JSON.parse(process.env.DIRAC_TEST_OTHER_ACCOUNTS ?? '[]');
const screenshots = process.env.ADD_ACCOUNT_SCREENSHOTS;
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const withOther = !!otherHomeserver && otherAccounts.length > 0;

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** The one login token the test provider hands out. */
const TOKEN = 'fixture-token';
/** Failure output never carries a login token. */
const scrubbed = (text) => String(text).replace(/loginToken=[^&#\s]*/g, 'loginToken=(hidden)');

const errors = [];
const consoleLines = [];

/** The row of a room in whichever room list is showing. */
const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`);
/** Whether an address shows `roomId`, which it may or may not encode. */
const showsRoom = (href, roomId) => decodeURIComponent(new URL(href).hash).includes(roomId);

const config = (servers) => ({
  defaultHomeserver: 0,
  homeserverList: servers,
  allowCustomHomeservers: false,
  hashRouter: { enabled: true, basename: '/' },
});

const watch = (page) => {
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) =>
    consoleLines.push(scrubbed(`${message.type()}: ${message.text()}`))
  );
  return page;
};

/**
 * Counts the prompts a sign-in opens to verify the new device as they show,
 * and goes on unverified from each when it is in the way of a step.
 */
const countPrompts = async (page) => {
  const seen = { prompts: 0 };
  await page.exposeFunction('diracTestPromptShown', () => {
    seen.prompts += 1;
  });
  await page.addInitScript(() => {
    // The sign-ins the app marks to be asked to verify, as it marks them.
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key, value) {
      if (key === 'dirac-verify-sign-ins') {
        try {
          const marked = /** @type {any} */ (window);
          marked.diracTestMarked = [
            ...(marked.diracTestMarked ?? []),
            ...Object.keys(JSON.parse(value)),
          ];
        } catch {
          // Not the app's own value.
        }
      }
      return write.call(this, key, value);
    };
    const counted = new WeakSet();
    new MutationObserver(() => {
      document.querySelectorAll('[data-testid="verify-later"]').forEach((button) => {
        if (counted.has(button)) return;
        counted.add(button);
        /** @type {any} */ (window).diracTestPromptShown();
      });
    }).observe(document, { subtree: true, childList: true });
  });
  await page.addLocatorHandler(page.getByTestId('verify-later'), async () => {
    await page
      .getByTestId('verify-later')
      .click({ timeout: 10_000 })
      .catch(async (error) => {
        if (await page.getByTestId('verify-later').isVisible()) throw error;
      });
  });
  return seen;
};

const newContext = async (servers, options = {}) => {
  const context = await browser.newContext(options);
  const json = config(servers);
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
  const page = watch(await context.newPage());
  const seen = await countPrompts(page);
  return { context, page, seen };
};

/** Signs in on the login page, with nobody signed in yet. */
const firstLogin = async (page, { user, password }) => {
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
};

/**
 * Opens Add Account over the page shown, as the rail's tile does: the same
 * page with `addAccount=1` in its query, as a new history entry.
 */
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

const signIn = async (dialog, { user, password }) => {
  await dialog.locator('input[name="usernameInput"]').fill(user);
  await dialog.locator('input[name="passwordInput"]').fill(password);
  await dialog.getByRole('button', { name: 'Login', exact: true }).click();
};

const cancel = async (page) => {
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
};

/** The provider fixture, whose servers offer single sign-on. */
let gate;

const pickServer = async (page, dialog, server) => {
  await dialog.locator('button[aria-pressed]').first().click(PATIENCE);
  await page.locator(`[data-server="${server}"]`).click(PATIENCE);
  await page.waitForFunction(
    (picked) =>
      new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('addAccountServer') ===
      picked,
    server,
    PATIENCE
  );
  // The picked server's own form, once it was looked up.
  await dialog
    .getByRole('button', { name: 'Continue with SSO' })
    .or(dialog.locator('input[name="usernameInput"]'))
    .first()
    .waitFor(PATIENCE);
  if (server === gate?.url) {
    await dialog.getByRole('button', { name: 'Continue with SSO' }).waitFor(PATIENCE);
  }
};

/**
 * Starts single sign-on from the dialog and returns the provider's page:
 * a window of its own, or the app's own page where the app leaves for it.
 */
const startSso = async (context, page, dialog) => {
  const opened = context.waitForEvent('page', { timeout: 20_000 }).catch(() => undefined);
  await dialog.getByRole('button', { name: 'Continue with SSO' }).click(PATIENCE);
  const approve = (where) => where.getByRole('link', { name: 'Approve' });
  const provider = await Promise.race([
    opened.then((popup) => popup && watch(popup)),
    approve(page)
      .waitFor(PATIENCE)
      .then(() => page),
  ]);
  const shown = provider ?? page;
  await approve(shown).waitFor(PATIENCE);
  return { provider: shown, inPlace: shown === page };
};

/**
 * Approves a sign-on its provider still shows. The app may have closed a
 * sign-on window of its own as its attempt ended; one left open is
 * approved, as a user might still do.
 */
const approveIfOpen = async (provider) => {
  await sleep(1000);
  if (provider.isClosed()) return;
  const approve = provider.getByRole('link', { name: 'Approve' });
  await approve.waitFor(PATIENCE).catch((error) => {
    if (!provider.isClosed()) throw error;
  });
  if (provider.isClosed()) return;
  // A window of its own closes as the sign-on comes back.
  await approve.click().catch(async (error) => {
    if (!provider.isClosed() && (await approve.isVisible().catch(() => false))) throw error;
  });
};

/** Where the browser keeps something that holds `secret`, of this page's origin. */
const keptAnywhere = (page, secret) =>
  page.evaluate(async (wanted) => {
    const found = [];
    const text = (value) => {
      const bytes = (v) => new TextDecoder('latin1').decode(v);
      try {
        if (typeof value === 'string') return value;
        if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return bytes(value);
        return JSON.stringify(value, (_, v) =>
          v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? bytes(v) : v
        );
      } catch {
        return String(value);
      }
    };
    const check = (where, value) => {
      if (text(value)?.includes(wanted)) found.push(where);
    };
    check('address', window.location.href);
    check('history state', window.history.state);
    check('cookies', document.cookie);
    [window.localStorage, window.sessionStorage].forEach((store, i) => {
      for (let k = 0; k < store.length; k += 1) {
        const key = store.key(k);
        check(`${i ? 'session' : 'local'}Storage ${key}`, `${key} ${store.getItem(key)}`);
      }
    });
    const names = (await indexedDB.databases?.()) ?? [];
    for (const { name } of names) {
      if (!name) continue;
      // eslint-disable-next-line no-await-in-loop
      const db = await new Promise((resolve) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => resolve(undefined);
      });
      if (!db) continue;
      for (const store of Array.from(db.objectStoreNames)) {
        // eslint-disable-next-line no-await-in-loop
        const values = await new Promise((resolve) => {
          try {
            const all = db.transaction(store).objectStore(store).getAll();
            all.onsuccess = () => resolve(all.result);
            all.onerror = () => resolve([]);
          } catch {
            resolve([]);
          }
        });
        values.forEach((value) => check(`IndexedDB ${name}/${store}`, value));
      }
      db.close();
    }
    if (window.caches) {
      for (const cacheName of await caches.keys()) {
        // eslint-disable-next-line no-await-in-loop
        const requests = await (await caches.open(cacheName)).keys();
        requests.forEach((request) => check(`cache ${cacheName}`, request.url));
      }
    }
    return found;
  }, secret);

/** The devices the homeserver has for an account. */
const deviceCount = async (who) => (await who.get('/devices')).devices.length;

/**
 * That the account `who` did not sign in: the homeserver has no device of
 * it beyond `before`, and no open tab lists its room `roomId`.
 */
const notSignedIn = async (context, who, before, roomId, what) => {
  assert.equal(await deviceCount(who), before, `${what}: a device was made`);
  for (const open of context.pages()) {
    if (!open.isClosed()) assert.equal(await row(open, roomId).count(), 0, `${what}: it opened`);
  }
};

const run = async (gate) => {
  const [first, second, viaSso, spare] = accounts;
  const me = await device(homeserver, first);
  const other = await device(homeserver, second);
  const hiking = await me.createRoom({ name: 'Weekend hiking', preset: 'public_chat' });
  const garden = await other.createRoom({ name: 'Garden club', preset: 'public_chat' });
  const ssoUser = await device(homeserver, viaSso);
  const bookClub = await ssoUser.createRoom({ name: 'Book club', preset: 'public_chat' });
  const spareUser = await device(homeserver, spare);
  await spareUser.createRoom({ name: 'Spare', preset: 'public_chat' });

  const servers = [homeserver, gate.url, ...(withOther ? [otherHomeserver] : [])];
  const { context, page } = await newContext(servers);
  try {
    await firstLogin(page, first);
    await row(page, hiking).getByText('Weekend hiking').click(PATIENCE);
    await page.getByTestId('room-title').getByText('Weekend hiking').waitFor(PATIENCE);
    const roomUrl = page.url();
    assert.ok(showsRoom(roomUrl, hiking), roomUrl);

    // The dialog opens over the room, which stays on the page under it.
    let dialog = await openAddAccount(page);
    assert.ok(await page.getByTestId('room-title').isVisible());
    await dialog.getByText('Sign in to another account.').waitFor();

    // Cancel goes back to the room as it was.
    await cancel(page);
    assert.equal(page.url(), roomUrl);
    await page.getByTestId('room-title').getByText('Weekend hiking').waitFor();

    // So does Back, and Escape.
    await openAddAccount(page);
    await page.goBack({ waitUntil: 'commit' });
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(page.url(), roomUrl);
    await openAddAccount(page);
    await page.keyboard.press('Escape');
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(page.url(), roomUrl);

    // A wrong password is said in the dialog, which stays usable; Cancel
    // then returns to the open account, untouched.
    dialog = await openAddAccount(page);
    await signIn(dialog, { user: second.user, password: 'not the password' });
    await dialog.getByText('Invalid Username or Password.').waitFor(PATIENCE);
    await cancel(page);
    assert.equal(page.url(), roomUrl);
    await row(page, hiking).waitFor(PATIENCE);

    // A reload in the middle keeps the dialog, on the server it had.
    dialog = await openAddAccount(page);
    await dialog.locator('input[name="usernameInput"]').fill(second.user);
    await page.reload();
    dialog = page.getByTestId('add-account');
    await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    await page.getByTestId('room-title').getByText('Weekend hiking').waitFor(PATIENCE);
    await cancel(page);
    assert.equal(page.url(), roomUrl);

    // A second account on the same homeserver opens at its Home, with its
    // own rooms and not the first account's.
    dialog = await openAddAccount(page);
    await signIn(dialog, second);
    await row(page, garden).getByText('Garden club').waitFor(PATIENCE);
    await page.waitForURL(/#\/home\/$/, PATIENCE);
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await row(page, hiking).count(), 0);
    // The new account's device is to be asked to be verified, as at any
    // sign-in: the app marks it so.
    const secondId = other.userId;
    await eventually(
      () =>
        page.evaluate(
          (id) => (Reflect.get(window, 'diracTestMarked') ?? []).includes(id),
          secondId
        ),
      { timeout: 30_000 }
    );

    // Signing in to the first account again switches to it and says so.
    dialog = await openAddAccount(page);
    await signIn(dialog, first);
    const notice = page.getByTestId('already-signed-in-notice');
    await notice.getByText(/^Switched to @.+, which was already signed in\.$/).waitFor(PATIENCE);
    await notice.getByRole('button', { name: 'OK' }).click();
    await row(page, hiking).waitFor(PATIENCE);

    // Signing in to the account that is open stays where it was.
    await row(page, hiking).getByText('Weekend hiking').click(PATIENCE);
    await page.waitForURL((url) => showsRoom(url.href, hiking), PATIENCE);
    const hikingUrl = page.url();
    dialog = await openAddAccount(page);
    await signIn(dialog, first);
    await notice.getByText(/^@.+ is already signed in\.$/).waitFor(PATIENCE);
    await notice.getByRole('button', { name: 'OK' }).click();
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(page.url(), hikingUrl);

    // Single sign-on in the browser opens its account at Home, and leaves
    // the login token nowhere: not in the address, the history, the saved
    // places of either account or any other store of the browser's.
    dialog = await openAddAccount(page);
    await pickServer(page, dialog, gate.url);
    const { provider } = await startSso(context, page, dialog);
    await provider.getByRole('link', { name: 'Approve' }).click(PATIENCE);
    await row(page, bookClub).getByText('Book club').waitFor(PATIENCE);
    await page.waitForURL(/#\/home\/$/, PATIENCE);
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    assert.deepEqual(await keptAnywhere(page, TOKEN), []);
    // Back from there leaves the dialog closed.
    await page.goBack({ waitUntil: 'commit' });
    await sleep(1500);
    assert.equal(await page.getByTestId('add-account').count(), 0, 'Back reopened Add Account');
    await page.goForward({ waitUntil: 'commit' });
    await sleep(1500);
    assert.equal(await page.getByTestId('add-account').count(), 0, 'Forward reopened it');
    assert.deepEqual(await keptAnywhere(page, TOKEN), []);

    // An account of another homeserver.
    if (withOther) {
      const elsewhere = await device(otherHomeserver, otherAccounts[0]);
      const orchard = await elsewhere.createRoom({ name: 'Orchard', preset: 'public_chat' });
      dialog = await openAddAccount(page);
      await pickServer(page, dialog, otherHomeserver);
      await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
      await signIn(dialog, otherAccounts[0]);
      await row(page, orchard).getByText('Orchard').waitFor(PATIENCE);
      await page.waitForURL(/#\/home\/$/, PATIENCE);
    }

    assert.deepEqual(errors, []);
  } catch (error) {
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-20);
    console.error(['URL', scrubbed(page.url())].join(': '));
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['PAGE', scrubbed(text.slice(0, 1500))].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  } finally {
    await context.close();
  }
};

/** What a case shows when it fails, without a login token in it. */
const explain = async (pages) => {
  for (const page of pages) {
    if (page.isClosed()) continue;
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['URL', scrubbed(page.url())].join(': '));
    console.error(['PAGE', scrubbed(text.slice(0, 1200))].join(': '));
  }
  const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-20);
  console.error(['ERRORS', JSON.stringify(errors)].join(': '));
  console.error(['CONSOLE', ...lines].join(' | '));
};

/**
 * A login token in an address the app did not send out for it signs nobody
 * in: one that names Add Account, opened with nobody signed in (the signed-in
 * pages send the browser on to the login page then), and one for the login
 * page with a sign-on this tab never started.
 */
const craftedTokens = async (gate) => {
  const { context, page } = await newContext([gate.url]);
  try {
    for (const address of [
      `${base}/?loginToken=${TOKEN}#/home/?addAccount=1&ssoAttempt=forged`,
      `${base}/?loginToken=${TOKEN}#/login/${encodeURIComponent(gate.url)}/?ssoAttempt=forged`,
    ]) {
      await page.goto(address);
      await sleep(10_000);
      assert.match(page.url(), /#\/login\//, `signed in from ${scrubbed(address)}`);
      assert.equal(await page.locator('[data-room-id]').count(), 0, scrubbed(address));
      assert.ok(!page.url().includes(TOKEN), 'the token stayed in the address');
      await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    }
  } catch (error) {
    await explain([page]);
    throw error;
  } finally {
    await context.close();
  }
};

/**
 * Single sign-on the user left before the provider sent the browser back
 * (Back out of the dialog) signs nobody in when it comes back after all.
 */
const ssoLeftBehind = async (gate) => {
  const [first, , viaSso] = accounts;
  await (await device(homeserver, first)).createRoom({ name: 'Errands', preset: 'public_chat' });
  const ssoUser = await device(homeserver, viaSso);
  const left = await ssoUser.createRoom({ name: 'Left behind', preset: 'public_chat' });
  const { context, page } = await newContext([homeserver, gate.url]);
  try {
    await firstLogin(page, first);
    const before = await deviceCount(ssoUser);
    const dialog = await openAddAccount(page);
    await pickServer(page, dialog, gate.url);
    const { provider, inPlace } = await startSso(context, page, dialog);
    // Where the app left for the provider: Back to the dialog first.
    if (inPlace) {
      await page.goBack({ waitUntil: 'commit' });
      await page.getByTestId('add-account').waitFor(PATIENCE);
    }
    await page.goBack({ waitUntil: 'commit' });
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    if (inPlace) {
      await page.goForward({ waitUntil: 'commit' });
      await page.getByTestId('add-account').waitFor(PATIENCE);
      await page.goForward({ waitUntil: 'commit' });
    }
    await approveIfOpen(provider);
    await sleep(10_000);
    await notSignedIn(context, ssoUser, before, left, 'the sign-on left behind');
  } catch (error) {
    await explain(context.pages());
    throw error;
  } finally {
    await context.close();
  }
};

/**
 * Single sign-on whose account of origin was signed out (in another tab)
 * while the provider had the browser signs nobody in when it comes back.
 */
const ssoAfterSignOut = async (gate) => {
  const [first, second, viaSso] = accounts;
  await (await device(homeserver, first)).createRoom({ name: 'Chores', preset: 'public_chat' });
  const ssoUser = await device(homeserver, viaSso);
  const after = await ssoUser.createRoom({ name: 'After sign-out', preset: 'public_chat' });
  const { context, page } = await newContext([homeserver, gate.url]);
  try {
    await firstLogin(page, first);
    let dialog = await openAddAccount(page);
    await signIn(dialog, second);
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    await page.waitForURL(/#\/home\/$/, PATIENCE);
    const before = await deviceCount(ssoUser);
    dialog = await openAddAccount(page);
    await pickServer(page, dialog, gate.url);
    const { provider } = await startSso(context, page, dialog);
    // The account the sign-on was started from signs out in another tab.
    const elsewhere = watch(await context.newPage());
    await countPrompts(elsewhere);
    await elsewhere.goto(`${base}/#/home/`);
    await elsewhere.getByTestId('account-tab').click(PATIENCE);
    await elsewhere.getByRole('button', { name: 'Logout', exact: true }).click(PATIENCE);
    await elsewhere
      .getByTestId('logout-dialog')
      .getByRole('button', { name: 'Logout', exact: true })
      .click(PATIENCE);
    await elsewhere.getByText('Chores').waitFor(PATIENCE);
    await approveIfOpen(provider);
    await sleep(10_000);
    await notSignedIn(context, ssoUser, before, after, 'the sign-on of a signed-out account');
  } catch (error) {
    await explain(context.pages());
    throw error;
  } finally {
    await context.close();
  }
};

/**
 * A login left (by Back) while the homeserver's answer is on its way: the
 * account is not signed in, and the device the homeserver made for it is
 * signed out again.
 */
const leftInFlight = async (gate, holds) => {
  const [first, , , target] = accounts;
  await (await device(homeserver, first)).createRoom({ name: 'Recipes', preset: 'public_chat' });
  const them = await device(homeserver, target);
  const theirs = await them.createRoom({ name: 'Never opened', preset: 'public_chat' });
  const { context, page } = await newContext([homeserver, gate.url]);
  try {
    await firstLogin(page, first);
    const before = await deviceCount(them);
    holds.set(target.user, 5000);
    const dialog = await openAddAccount(page);
    await pickServer(page, dialog, gate.url);
    await signIn(dialog, target);
    await eventually(async () => (await deviceCount(them)) > before, { timeout: 20_000 });
    await page.goBack({ waitUntil: 'commit' });
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    await eventually(async () => (await deviceCount(them)) === before, { timeout: 45_000 }).catch(
      async () => {
        throw new Error(
          `the device the canceled login made is still there (${await deviceCount(
            them
          )} of ${before})`
        );
      }
    );
    await sleep(3000);
    assert.equal(await row(page, theirs).count(), 0, 'the canceled login opened its account');
    await page.reload();
    await page.locator('[data-room-id]').first().waitFor(PATIENCE);
    assert.equal(await row(page, theirs).count(), 0, 'the canceled login signed in');
  } catch (error) {
    await explain([page]);
    throw error;
  } finally {
    holds.clear();
    await context.close();
  }
};

/**
 * The user goes elsewhere while the account they just signed in gets its
 * rooms: the dialog has closed over the page under it, and the switch to the
 * new account, still waiting, is given up. The page the user went to stays,
 * in the account it belongs to, also once the new account is ready.
 */
const wentElsewhere = async (gate, syncHolds) => {
  const [first, , , target] = accounts;
  const mine = await device(homeserver, first);
  const recipes = await mine.createRoom({ name: 'Recipes', preset: 'public_chat' });
  const garden = await mine.createRoom({ name: 'Garden', preset: 'public_chat' });
  const theirs = await (
    await device(homeserver, target)
  ).createRoom({ name: 'Never opened', preset: 'public_chat' });
  const { context, page } = await newContext([homeserver, gate.url]);
  try {
    await firstLogin(page, first);
    await row(page, recipes).click(PATIENCE);
    await page.waitForFunction((id) => decodeURIComponent(location.hash).includes(id), recipes);
    // Each room list sync of the new account waits, shorter than the switch
    // waits for its rooms: the dialog closes over the page under it, and the
    // switch to the new account is still on its way.
    syncHolds.set(target.user, 7_000);
    // From the rail's tile, as a user opens it: the dialog's pages follow
    // the page under it in the history.
    await page.getByTestId('add-account-tab').click(PATIENCE);
    const dialog = page.getByTestId('add-account');
    await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    await pickServer(page, dialog, gate.url);
    await signIn(dialog, target);
    // Signed in: the dialog closes over the page under it, and the switch
    // waits for the new account's rooms.
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
    await page.waitForFunction((id) => decodeURIComponent(location.hash).includes(id), recipes);
    await row(page, garden).click(PATIENCE);
    await page.waitForFunction((id) => decodeURIComponent(location.hash).includes(id), garden);
    // Past the holds, with the new account's rooms in.
    await sleep(15_000);
    assert.ok(showsRoom(page.url(), garden), `went on to ${scrubbed(page.url())}`);
    await row(page, garden).waitFor({ timeout: 5000 });
    assert.equal(await row(page, theirs).count(), 0, "the new account's page opened");
  } catch (error) {
    await explain([page]);
    throw error;
  } finally {
    syncHolds.clear();
    await context.close();
  }
};

/**
 * The account list names the new account a while after its sign-in
 * answered, as on a busy device (the answer comes from the account's worker,
 * the list from the hub): the account opens all the same once it is listed,
 * where the dialog once stayed open for good.
 */
const listLate = async () => {
  const [first, , , target] = accounts;
  const theirs = await (
    await device(homeserver, target)
  ).createRoom({ name: 'Listed late', preset: 'public_chat' });
  const { context, page } = await newContext([homeserver]);
  // What the hub sends of its lists waits, while the page says so.
  await context.addInitScript(() => {
    const scope = /** @type {any} */ (window);
    const Real = window.SharedWorker;
    if (!Real) return;
    scope.SharedWorker = function SharedWorker(/** @type {any} */ url, /** @type {any} */ options) {
      const worker = new Real(url, options);
      const name = typeof options === 'string' ? options : options?.name;
      if (name === 'dirac-hub') {
        const { port } = worker;
        let handler = null;
        port.addEventListener('message', (event) => {
          const hold = scope.diracTestHoldHubDiffs;
          if (hold && event.data?.t === 'diff') setTimeout(() => handler?.(event), hold);
          else handler?.(event);
        });
        Object.defineProperty(port, 'onmessage', {
          get: () => handler,
          set: (next) => {
            handler = next;
            port.start();
          },
        });
      }
      return worker;
    };
  });
  try {
    await firstLogin(page, first);
    const dialog = await openAddAccount(page);
    await page.evaluate(() => {
      /** @type {any} */ (window).diracTestHoldHubDiffs = 4000;
    });
    await signIn(dialog, target);
    await row(page, theirs).waitFor(PATIENCE);
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
  } catch (error) {
    await explain([page]);
    throw error;
  } finally {
    await context.close();
  }
};

/**
 * Two tabs with Add Account open: one is left (by Back) while the other
 * signs in. The account the other tab signed in stays signed in.
 */
const twoTabs = async (gate, holds) => {
  const [first, second, third] = accounts;
  await (await device(homeserver, first)).createRoom({ name: 'Book swap', preset: 'public_chat' });
  const them = await device(homeserver, second);
  const theirs = await them.createRoom({ name: 'Second tab', preset: 'public_chat' });
  const { context, page: left } = await newContext([homeserver, gate.url]);
  const staying = watch(await context.newPage());
  await countPrompts(staying);
  try {
    await firstLogin(left, first);
    await staying.goto(`${base}/#/home/`);
    await staying.locator('[data-room-id]').first().waitFor(PATIENCE);
    const leftDialog = await openAddAccount(left);
    await pickServer(left, leftDialog, gate.url);
    const stayingDialog = await openAddAccount(staying);
    await pickServer(staying, stayingDialog, gate.url);
    holds.set(second.user, 3000);
    holds.set(third.user, 3000);
    await signIn(stayingDialog, second);
    await sleep(300);
    await signIn(leftDialog, third);
    await sleep(600);
    await left.goBack({ waitUntil: 'commit' });
    await row(staying, theirs).waitFor(PATIENCE);
    await sleep(8000);
    await staying.reload();
    await row(staying, theirs).waitFor(PATIENCE);
  } catch (error) {
    await explain([left, staying]);
    throw error;
  } finally {
    holds.clear();
    await context.close();
  }
};

/** Pictures of the dialog for a design read, one context per look. */
const takeScreenshots = async () => {
  mkdirSync(screenshots, { recursive: true });
  const [, , , spare] = accounts;
  const looks = [
    ['desktop', { width: 1280, height: 800 }],
    ['phone', { width: 390, height: 844 }],
  ];
  for (const [form, viewport] of looks) {
    for (const colorScheme of ['light', 'dark']) {
      const { context, page } = await newContext([homeserver], {
        viewport,
        colorScheme,
        deviceScaleFactor: 2,
        isMobile: form === 'phone',
        hasTouch: form === 'phone',
      });
      try {
        await firstLogin(page, spare);
        await page.waitForTimeout(1500);
        const name = (what) => join(screenshots, `${what}-${form}-${colorScheme}.png`);
        const dialog = await openAddAccount(page);
        await page.waitForTimeout(500);
        await page.screenshot({ path: name('1-open') });
        await signIn(dialog, { user: 'someone', password: 'not the password' });
        await dialog.getByText('Invalid Username or Password.').waitFor(PATIENCE);
        await page.screenshot({ path: name('2-wrong-password') });
        await dialog.getByRole('link', { name: 'Register' }).click();
        await dialog.getByText('Already have an account?').waitFor(PATIENCE);
        await page.waitForTimeout(500);
        await page.screenshot({ path: name('3-register') });
        await cancel(page);
        await page.waitForTimeout(300);
        await page.screenshot({ path: name('4-after-cancel') });
      } finally {
        await context.close();
      }
    }
  }
};

const holds = new Map();
const syncHolds = new Map();
gate = await ssoGate(homeserver, accounts[2], {
  holdLogin: (user) => holds.get(user),
  holdSync: (user) => syncHolds.get(user),
});
// `ADD_ACCOUNT_ONLY` names the cases to run, comma-separated; all by default.
const only = process.env.ADD_ACCOUNT_ONLY?.split(',');
const cases = {
  run: () => run(gate),
  craftedTokens: () => craftedTokens(gate),
  ssoLeftBehind: () => ssoLeftBehind(gate),
  ssoAfterSignOut: () => ssoAfterSignOut(gate),
  leftInFlight: () => leftInFlight(gate, holds),
  twoTabs: () => twoTabs(gate, holds),
  wentElsewhere: () => wentElsewhere(gate, syncHolds),
  listLate: () => listLate(),
};
try {
  for (const [name, runCase] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    await runCase();
    console.log(`passed: ${name}`);
  }
  if (screenshots) await takeScreenshots();
  console.log(
    JSON.stringify({
      browser: browserName,
      cancel: true,
      failed: true,
      reload: true,
      sameServer: true,
      duplicate: true,
      sso: true,
      tokenNowhere: true,
      craftedTokens: true,
      ssoLeftBehind: true,
      ssoAfterSignOut: true,
      leftInFlight: true,
      twoTabs: true,
      wentElsewhere: true,
      listLate: true,
      otherServer: withOther,
      screenshots: !!screenshots,
    })
  );
} finally {
  gate.close();
  await browser.close();
}
