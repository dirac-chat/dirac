// Deleting an account from Settings > Account, against a real homeserver
// behind a proxy (`gate` below) that can drop the request, lose its answer,
// answer for the homeserver as a broken proxy would, redirect it, hold it,
// or cut every connection after it. Two accounts are signed in; the first
// one added is deleted after every way it can fail: the user gives up at the
// password; the request never reaches the homeserver, a proxy answers 502 or
// 504, or redirects it elsewhere (the page says it does not know, and what
// it found when it checked); a wrong password. Each leaves it signed in and
// able to sign in, and the password goes to the homeserver once a try and
// nowhere else. Then it is deleted for good, with its messages erased,
// and every connection is cut after the homeserver's answer: the page says
// the account is deleted, no credentials are kept, and nothing of it stays
// on the device. More accounts are added and deleted: with the answer lost
// after the homeserver did it, and the browser's own second sending of the
// request refused for its session (the page says it does not know, sends
// the user to log in again, and removes it only on the user's press, on
// every screen that offers to); with the page giving up on the backend
// while the homeserver holds the request, and a second tab with its dialog
// open meanwhile (told one is under way, and offered nothing that asks),
// both tabs then closed (the next start still says it does not know); with every page closed between the homeserver's
// answer and the removal (the next start keeps no text or setting of it);
// and with every page closed while the homeserver holds the request, which
// it carries out after (the next start says it does not know). The other
// account goes on throughout. The sign-in and registration pages name the
// terms of use. It needs a homeserver and eight fresh accounts,
// which it closes for good: see the README.
//
// DELETE_ACCOUNT_LOOK is `desktop-light` (the default), `desktop-dark`,
// `phone-light` or `phone-dark`; DELETE_ACCOUNT_SHOTS names a directory for
// a capture of every step. Runners that pass no environment of their own can
// put the same in `tmp/delete-account.json` (in `web/`): { "look", "shots",
// "accounts" }.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const options = await readFile(new URL('../tmp/delete-account.json', import.meta.url), 'utf8')
  .then((text) => JSON.parse(text))
  .catch(() => ({}));
/** Where a provider manages the accounts, two accounts it made for this run. */
const provider = !!options.provider;
const accounts = options.accounts ?? JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < (provider ? 3 : 8)) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and eight DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const look = process.env.DELETE_ACCOUNT_LOOK ?? options.look ?? 'desktop-light';
const shots = process.env.DELETE_ACCOUNT_SHOTS ?? options.shots;
const [form, colorScheme] = look.split('-');
const phone = form === 'phone';

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
const TERMS_URL = 'https://app.dirac.chat/terms.html';

/**
 * The proxy, for each deactivation that carries the user's answer (`mode`):
 * - 'pass': passed on;
 * - 'drop': cut off before the homeserver sees it, until the suite sets
 *   'pass' again (a browser sends a request again by itself when its reused
 *   connection was cut);
 * - 'lose': the next one reaches the homeserver, its answer is cut off, and
 *   the mode goes back to 'pass';
 * - 'badGateway', 'gatewayTimeout': answered 502 with a page, or 504 with
 *   `{}`, as a proxy does, without reaching the homeserver;
 * - 'redirect': answered 307 to another address (`elsewhere`, which counts
 *   what reaches it);
 * - 'hold': kept until `release()`, then passed on;
 * - 'last': passed on with its answer, and every connection after it cut
 *   (`offline`) until the suite turns it off.
 * `answers` counts the deactivations with the user's answer that reached
 * the proxy, `deactivations` those passed on. A login's answer names no
 * other homeserver, so the app stays here.
 */
const gate = {
  mode: 'pass',
  url: '',
  deactivations: 0,
  answers: 0,
  dropped: 0,
  offline: false,
  held: /** @type {(() => void) | undefined} */ (undefined),
  release() {
    const go = this.held;
    this.held = undefined;
    go?.();
  },
};
const elsewhere = { url: '', requests: 0, bodies: /** @type {string[]} */ ([]) };
const recorder = http.createServer(async (incoming, outgoing) => {
  elsewhere.requests += 1;
  elsewhere.bodies.push((await buffer(incoming)).toString());
  outgoing.writeHead(200, { 'access-control-allow-origin': '*' }).end('{}');
});
recorder.listen(0, '127.0.0.1');
await once(recorder, 'listening');
const recorderAddress = recorder.address();
elsewhere.url = `http://127.0.0.1:${
  typeof recorderAddress === 'object' && recorderAddress ? recorderAddress.port : 0
}`;
const proxy = http.createServer(async (incoming, outgoing) => {
  if (gate.offline) {
    incoming.socket.destroy();
    return;
  }
  const target = new URL(incoming.url ?? '/', homeserver);
  if (target.pathname.startsWith('/.well-known/')) {
    outgoing.writeHead(404, { 'access-control-allow-origin': '*' }).end();
    return;
  }
  const body = await buffer(incoming);
  const post = incoming.method === 'POST';
  const answered = post && /\/account\/deactivate$/.test(target.pathname);
  const withAnswer = answered && body.toString().includes('"auth"');
  if (withAnswer) gate.answers += 1;
  if (withAnswer && gate.mode === 'drop') {
    gate.dropped += 1;
    incoming.socket.destroy();
    return;
  }
  const cors = { 'access-control-allow-origin': '*' };
  if (withAnswer && gate.mode === 'badGateway') {
    outgoing
      .writeHead(502, { ...cors, 'content-type': 'text/html' })
      .end('<html><body><h1>502 Bad Gateway</h1></body></html>');
    return;
  }
  if (withAnswer && gate.mode === 'gatewayTimeout') {
    outgoing.writeHead(504, { ...cors, 'content-type': 'application/json' }).end('{}');
    return;
  }
  if (withAnswer && gate.mode === 'redirect') {
    outgoing
      .writeHead(307, {
        ...cors,
        'access-control-expose-headers': 'location',
        location: `${elsewhere.url}${target.pathname}`,
      })
      .end();
    return;
  }
  if (withAnswer && gate.mode === 'hold') {
    await new Promise((resolve) => {
      gate.held = () => resolve(undefined);
    });
  }
  if (withAnswer) gate.deactivations += 1;
  const lose = withAnswer && gate.mode === 'lose';
  if (lose) gate.mode = 'pass';
  const last = withAnswer && gate.mode === 'last';
  const login = post && /\/login$/.test(target.pathname);
  // The rig's provider is served over http on loopback, which the app
  // refuses as an account page: its metadata is given as https, and the
  // browser answers its pages (`runProvider`).
  const metadata = provider && /\/auth_metadata$/.test(target.pathname);
  const request = http.request(
    target,
    { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
    (response) => {
      if (lose) {
        response.resume();
        response.once('end', () => incoming.socket.destroy());
        return;
      }
      if (last) {
        response.once('end', () => {
          gate.mode = 'pass';
          gate.offline = true;
        });
      }
      if (metadata && response.statusCode === 200) {
        const parts = [];
        response.on('data', (part) => parts.push(part));
        response.once('end', () => {
          outgoing.writeHead(200, {
            'access-control-allow-origin': '*',
            'content-type': 'application/json',
          });
          outgoing.end(Buffer.concat(parts).toString().replaceAll('http://', 'https://'));
        });
        return;
      }
      if (!login || response.statusCode !== 200) {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
        return;
      }
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.once('end', () => {
        const answer = JSON.parse(Buffer.concat(parts).toString());
        delete answer.well_known;
        outgoing.writeHead(200, {
          'access-control-allow-origin': '*',
          'content-type': 'application/json',
        });
        outgoing.end(JSON.stringify(answer));
      });
    }
  );
  request.on('error', () => outgoing.destroy());
  request.end(body);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const address = proxy.address();
gate.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

const lines = [];
let step = 0;
const shoot = async (page, name) => {
  if (!shots) return;
  step += 1;
  await page.waitForTimeout(700);
  await page.screenshot({
    path: path.join(shots, `${String(step).padStart(2, '0')}-${name}-${look}.png`),
  });
};

/**
 * A tab whose deletion dialog was open while another tab asked: it shows
 * that a deletion is under way, and offers neither to ask nor to ask again.
 */
const underWayElsewhere = async (tab, userId) => {
  const shown = tab.locator('[data-testid="delete-account-dialog"][data-phase="unknown-underWay"]');
  await shown.waitFor({ timeout: 60_000 });
  const text = await shown.innerText();
  assert.ok(text.includes(`Dirac does not know whether ${userId} was deleted.`), text);
  assert.ok(text.includes("Dirac is still waiting for your homeserver's answer."), text);
  for (const name of ['Delete Account', 'Ask Again']) {
    assert.equal(
      await shown.getByRole('button', { name, exact: true }).count(),
      0,
      `${name} is offered while a deletion is under way`
    );
  }
};

/** What the homeserver says to a sign-in with the password. */
const loginStatus = async ({ user, password }) => {
  const response = await fetch(`${homeserver}/_matrix/client/v3/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user },
      password,
    }),
  });
  const json = await response.json();
  if (response.ok) {
    // The look leaves no device behind.
    await fetch(`${homeserver}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${json.access_token}` },
    });
  }
  return { status: response.status, errcode: json.errcode };
};

const shownAccount = (page) => page.evaluate(() => document.documentElement.dataset.account);

/** The names of the browser's databases of the slot that holds `userId`. */
const storesOf = (page, userId) =>
  page.evaluate(async (wanted) => {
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
    const session = entries.find(
      ([key, value]) =>
        String(key).startsWith('session/') && String(value).includes(JSON.stringify(wanted))
    );
    if (!session) return { slot: undefined, stores: [] };
    const slot = String(session[0]).slice('session/'.length);
    const names = ((await indexedDB.databases()) ?? []).map((d) => d.name ?? '');
    return { slot, stores: names.filter((name) => name.startsWith(`dirac-${slot}`)) };
  }, userId);

const databases = (page) =>
  page.evaluate(async () => ((await indexedDB.databases()) ?? []).map((d) => d.name ?? ''));

/** Signs in with Add Account over the page shown; the new account shows. */
const addAccount = async (page, { user, password }) => {
  await page.evaluate(() => {
    const [where, query = ''] = window.location.hash.slice(1).split('?');
    const params = new URLSearchParams(query);
    params.set('addAccount', '1');
    window.location.hash = `${where}?${params}`;
  });
  const dialog = page.getByTestId('add-account');
  const username = dialog.locator('input[name="usernameInput"]');
  await username.waitFor(PATIENCE);
  await username.evaluate(
    (input, values) => {
      const userInput = /** @type {HTMLInputElement} */ (input);
      const passwordInput = /** @type {HTMLInputElement} */ (
        userInput.form.elements.namedItem('passwordInput')
      );
      userInput.value = values.user;
      passwordInput.value = values.password;
      userInput.form.requestSubmit();
    },
    { user, password }
  );
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForFunction(
    (localpart) => document.documentElement.dataset.account?.startsWith(`@${localpart}:`),
    user,
    PATIENCE
  );
};

/** The keys of the backend's registry and stored sessions in this browser. */
const appKeys = (page) =>
  page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('dirac-app');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const keys = await new Promise((resolve, reject) => {
      const request = db.transaction('values').objectStore('values').getAllKeys();
      request.onsuccess = () => resolve(request.result.map(String));
      request.onerror = () => reject(request.error);
    });
    db.close();
    return keys;
  });

/** The text of the dialog's not-known state, waited for. */
const notKnownSaid = async (page, found) => {
  await page
    .locator(`[data-testid="delete-account-dialog"][data-phase="unknown-${found}"]`)
    .waitFor({ timeout: 120_000 });
  return page.getByTestId('delete-account-not-known').innerText();
};

/** Opens Settings > Account > Delete Account for the account shown. */
const openDeletion = async (page) => {
  await page.getByTestId('account-tab').click(PATIENCE);
  await page.getByRole('button', { name: 'Account', exact: true }).first().click(PATIENCE);
  await page.getByTestId('delete-account').scrollIntoViewIfNeeded(PATIENCE);
  await page.getByTestId('delete-account').click();
  await page
    .locator('[data-testid="delete-account-dialog"][data-phase="confirm"]')
    .waitFor(PATIENCE);
};

/** Answers the password question of the dialog shown. */
const givePassword = async (page, password) => {
  const dialog = page.getByTestId('delete-account-dialog');
  await page.getByRole('button', { name: 'Delete Account', exact: true }).click();
  await page
    .locator('[data-testid="delete-account-dialog"][data-phase="password"]')
    .waitFor(PATIENCE);
  await dialog.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Delete Account', exact: true }).click();
};

const showsAccount = (page, id) =>
  page.waitForFunction((wanted) => document.documentElement.dataset.account === wanted, id, {
    timeout: 120_000,
  });

const run = async (page, context) => {
  const [stays, deleted, lost, joiner, held, killed, cut] = accounts;
  const other = await device(homeserver, stays);
  const me = await device(homeserver, deleted);
  const room = await other.createRoom({ name: 'Farewell', preset: 'public_chat' });
  await me.join(room);
  await me.send(room, 'Goodbye from a test account');
  await me.post('/logout', {});

  // The sign-in and registration pages name the terms of use.
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  const terms = page.getByTestId('terms-notice');
  await terms.waitFor(PATIENCE);
  assert.equal(
    await terms.getByRole('link', { name: 'Terms of Use' }).getAttribute('href'),
    TERMS_URL
  );
  assert.match(await terms.innerText(), /By continuing, you agree to Dirac.s Terms of Use\./);
  await shoot(page, 'sign-in-terms');
  await page.goto(`${base}/#/register/${encodeURIComponent(gate.url)}/`);
  await page.getByText('Already have an account?').waitFor(PATIENCE);
  await page.getByTestId('terms-notice').waitFor(PATIENCE);
  await shoot(page, 'register-terms');

  // One account stays; the one to delete is added beside it.
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(stays.user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(stays.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  const staysId = await shownAccount(page);
  await addAccount(page, deleted);
  const deletedId = await shownAccount(page);
  assert.equal(deletedId, me.userId);
  const { slot, stores } = await storesOf(page, deletedId);
  assert.ok(slot && stores.length > 0, `no stores of ${deletedId}: ${JSON.stringify(stores)}`);

  // Settings > Account ends with Delete Account, for the account shown.
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.getByTestId('account-tab').click(PATIENCE);
  await button('Account').first().click(PATIENCE);
  const open = page.getByTestId('delete-account');
  await open.scrollIntoViewIfNeeded(PATIENCE);
  await page
    .getByText(`Delete ${deletedId} on its homeserver, for good, and remove it from this device.`)
    .waitFor(PATIENCE);
  await shoot(page, 'settings-section');
  await open.click();
  const dialog = page.getByTestId('delete-account-dialog');
  const phase = (name) =>
    page.locator(`[data-testid="delete-account-dialog"][data-phase="${name}"]`).waitFor(PATIENCE);
  await phase('confirm');
  const said = await dialog.innerText();
  [
    `${deletedId} will be deleted on its homeserver, for good.`,
    'It leaves all rooms, every device is signed out, and nobody can use this Matrix ID again.',
    'Messages you sent stay with the people who received them.',
    "Dirac then removes the account's messages and keys from this device.",
    'Also ask to erase my messages',
    'People who join later no longer see them, if your homeserver supports it.',
    'What happens to my data',
  ].forEach((words) =>
    assert.ok(said.includes(words), `the dialog does not say "${words}": ${said}`)
  );
  assert.equal(
    await dialog.getByRole('link', { name: 'What happens to my data' }).getAttribute('href'),
    'https://app.dirac.chat/delete-account.html'
  );
  assert.ok(!said.includes('asks for nothing'), said);
  await shoot(page, 'dialog-confirm');

  // Given up at the password: nothing changes.
  await button('Delete Account').click();
  await phase('password');
  await page
    .getByText('Your homeserver asks for your password before it deletes your account.')
    .waitFor();
  await shoot(page, 'dialog-password');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await phase('confirm');
  assert.equal(await shownAccount(page), deletedId);
  assert.equal((await loginStatus(deleted)).status, 200, 'given up, and the account was closed');

  // No answer that says anything: the request never reaches the homeserver,
  // a proxy answers 502 or 504 for it, or redirects it to another address.
  // Each time the page says it does not know, and what it found when it
  // checked; the password went once to the homeserver's address, and
  // nowhere else.
  const unanswered = [
    ['drop', 'dialog-not-known-dropped'],
    ['badGateway', 'dialog-not-known-502'],
    ['gatewayTimeout', 'dialog-not-known-504'],
    ['redirect', 'dialog-not-known-redirected'],
  ];
  /** @param {string[]} one */
  const unansweredOnce = async (one) => {
    const [mode, shot] = one;
    const before = gate.answers;
    gate.mode = mode;
    await givePassword(page, deleted.password);
    const text = await notKnownSaid(page, 'open');
    gate.mode = 'pass';
    assert.ok(
      text.includes(`Dirac does not know whether ${deletedId} was deleted.`),
      `${mode}: ${text}`
    );
    assert.ok(
      text.includes('When Dirac looked right after, the account was still there'),
      `${mode}: ${text}`
    );
    assert.ok(text.includes('Nothing was removed from this device.'), `${mode}: ${text}`);
    assert.ok(!/not deleted|Nothing was deleted/.test(text), `${mode}: ${text}`);
    if (mode !== 'drop')
      assert.equal(gate.answers - before, 1, `${mode}: the password was sent again`);
    await shoot(page, shot);
    // The check can be repeated.
    await button('Check Again').click();
    await notKnownSaid(page, 'open');
    assert.equal(await shownAccount(page), deletedId);
    assert.equal((await loginStatus(deleted)).status, 200, `${mode}, and the account was closed`);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    // Opened again, it still does not know: the backend kept the record.
    await open.click();
    await phase('unknown-unchecked');
    const kept = await dialog.innerText();
    assert.ok(kept.includes(`Dirac does not know whether ${deletedId} was deleted.`), kept);
    assert.ok(!kept.includes('could not reach'), `${mode}: ${kept}`);
    await button('Ask Again').click();
    await phase('confirm');
  };
  await unanswered.reduce(
    (before, one) => before.then(() => unansweredOnce(one)),
    Promise.resolve()
  );
  assert.ok(gate.dropped > 0, 'nothing was dropped');
  assert.equal(elsewhere.requests, 0, `the redirect was followed: ${elsewhere.bodies.join(' | ')}`);
  assert.equal(gate.deactivations, 0, 'a request with the password reached the homeserver');

  // A wrong password is asked again, with the homeserver's word, and the
  // field no longer holds what was sent.
  // This time with the messages erased.
  await dialog.getByTestId('delete-account-erase').click();
  await givePassword(page, 'not the password');
  await dialog.getByText('That is not your password.').waitFor(PATIENCE);
  assert.equal(await dialog.locator('input[name="passwordInput"]').inputValue(), '');
  await shoot(page, 'dialog-wrong-password');
  assert.equal((await loginStatus(deleted)).status, 200, 'refused, and the account was closed');

  // The screen of a confirmed deletion that could not be recorded, captured
  // with the development build's stand-in for that answer (the backend's
  // own handling of it is tested in `deactivate::tests`), on a request that
  // never reaches the homeserver: the account stays, and so does the screen.
  if (shots) {
    await page.evaluate(() => {
      globalThis.diracTestDeletionAnswer = {
        t: 'closed',
        recorded: false,
        removed: false,
        error: 'the account registry did not answer',
      };
    });
    gate.mode = 'drop';
    await dialog.locator('input[name="passwordInput"]').fill(deleted.password);
    await button('Delete Account').click();
    const removeFailed = page.getByTestId('delete-account-remove-failed').first();
    await removeFailed.waitFor({ timeout: 120_000 });
    const failedText = await removeFailed.innerText();
    assert.ok(failedText.includes(`Your homeserver deleted ${deletedId}.`), failedText);
    await shoot(page, 'remove-failed');
    await page.evaluate(() => {
      delete globalThis.diracTestDeletionAnswer;
    });
    gate.mode = 'pass';
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    await open.click();
    await phase('unknown-unchecked');
    await button('Ask Again').click();
    await phase('confirm');
    await dialog.getByTestId('delete-account-erase').click();
    await button('Delete Account').click();
    await phase('password');

    // The screen of a refusal, with the session working when Dirac looked
    // (the backend's handling of it is tested in `deactivate::tests`): it
    // says only that, never that the account was not deleted.
    await page.evaluate(() => {
      globalThis.diracTestDeletionAnswer = {
        t: 'refused',
        reason: 'Deactivating accounts is turned off on this server.',
      };
    });
    gate.mode = 'drop';
    await dialog.locator('input[name="passwordInput"]').fill(deleted.password);
    await button('Delete Account').click();
    const refused = page.getByTestId('delete-account-refused').first();
    await refused.waitFor({ timeout: 120_000 });
    const refusedText = await refused.innerText();
    assert.ok(refusedText.includes('Your homeserver refused to delete the account.'), refusedText);
    assert.ok(refusedText.includes('It still worked when Dirac checked.'), refusedText);
    assert.ok(!/not deleted|wasn't deleted/.test(refusedText), refusedText);
    await shoot(page, 'refused');
    await page.evaluate(() => {
      delete globalThis.diracTestDeletionAnswer;
    });
    gate.mode = 'pass';
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    await open.click();
    await phase('unknown-unchecked');
    await button('Ask Again').click();
    await phase('confirm');
    await dialog.getByTestId('delete-account-erase').click();
    await button('Delete Account').click();
    await phase('password');
  }

  // The right one: the account is closed, and every connection is cut once
  // the homeserver answered: the page says the account is deleted, nothing
  // of its session is kept, and the backend removes it by itself.
  gate.mode = 'last';
  await dialog.locator('input[name="passwordInput"]').fill(deleted.password);
  await button('Delete Account').click();
  const notice = page.getByTestId('session-left-notice');
  await notice.waitFor({ timeout: 120_000 });
  const told = await notice.innerText();
  assert.match(told, /Account Deleted/);
  assert.ok(
    told.includes(`${deletedId} was deleted by its homeserver and removed from this device.`),
    told
  );
  const box = await notice.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(
    box && viewport && box.height < viewport.height / 2,
    `the notice is not a small dialog: ${JSON.stringify(box)}`
  );
  await shoot(page, 'deleted-notice');
  assert.ok(gate.offline, 'the connections were not cut');
  gate.offline = false;
  const keys = await appKeys(page);
  assert.ok(!keys.some((key) => key.startsWith('unended/')), `credentials kept: ${keys}`);
  assert.ok(!keys.includes(`session/${slot}`), `its session is still stored: ${keys}`);
  await notice.getByRole('button', { name: 'OK' }).click();
  await showsAccount(page, staysId);
  await shoot(page, 'other-account-shown');
  const login = await loginStatus(deleted);
  assert.ok(
    [401, 403].includes(login.status),
    `the closed account signs in: ${JSON.stringify(login)}`
  );
  console.log(`a login of the deleted account: ${login.status} ${login.errcode}`);
  await eventually(
    async () => !(await databases(page)).some((name) => name.startsWith(`dirac-${slot}`)),
    PATIENCE
  );
  assert.equal(
    (await storesOf(page, deletedId)).slot,
    undefined,
    'its stored session is still here'
  );
  // The account left the room it was in, and the other one is still there.
  await eventually(
    async () => {
      const { joined } = await other.get(`/rooms/${encodeURIComponent(room)}/joined_members`);
      return !(deletedId in joined) && staysId in joined;
    },
    { timeout: 120_000 }
  );
  // Erased: someone who joins later is not shown its message (where the
  // homeserver erases; told, not required, elsewhere).
  const later = await device(homeserver, joiner);
  await later.join(room);
  const { chunk } = await later.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=50`);
  const kept = chunk.find((event) => event.sender === deletedId && event.type === 'm.room.message');
  console.log(
    `erase: the message ${kept?.content?.body ? 'is still shown' : 'is gone'} to a later member`
  );
  const synapse = await fetch(`${homeserver}/_synapse/admin/v1/server_version`).then(
    (response) => response.ok,
    () => false
  );
  if (synapse)
    assert.ok(!kept?.content?.body, 'Synapse kept the erased message for a later member');

  // After a reload the deleted account does not come back.
  await page.reload();
  await showsAccount(page, staysId);
  const rail = await page
    .locator('[data-testid="account-group"]')
    .evaluateAll((groups) =>
      groups.map((group) => /** @type {HTMLElement} */ (group).dataset.account)
    );
  assert.ok(!rail.includes(deletedId), `the rail still has ${deletedId}`);

  // The answer is lost after the homeserver closed the account: the page
  // says it does not know, sends the user to log in again first, and
  // removes it only when asked.
  await addAccount(page, lost);
  const lostId = await shownAccount(page);
  await openDeletion(page);
  gate.mode = 'lose';
  await givePassword(page, lost.password);
  const ended = page.locator('[data-testid="session-ended"][data-deletion="notKnown"]');
  await ended.waitFor({ timeout: 120_000 });
  const endedText = await ended.innerText();
  [
    `Dirac does not know whether ${lostId} was deleted.`,
    'The answer got lost, and this device has since been signed out.',
    'Try logging in again. If it works, the account still exists.',
    'in no key backup, exported key file or other verified device',
  ].forEach((words) => assert.ok(endedText.includes(words), endedText));
  await shoot(page, 'answer-lost');
  assert.ok((await loginStatus(lost)).status !== 200, 'the lost answer hid a refusal');
  // Left alone, it stays.
  await page.waitForTimeout(5_000);
  assert.ok((await storesOf(page, lostId)).slot, 'removed without the press');
  // Logging in again answers the question: the homeserver says so.
  await ended.getByRole('button', { name: 'Log In Again' }).click();
  const loginPassword = page.locator('input[name="passwordInput"]');
  await loginPassword.waitFor(PATIENCE);
  await loginPassword.fill(lost.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  // Some homeservers say it was deactivated, Synapse that the password is
  // not right: either way the login is refused.
  await page
    .getByText(/This account has been deactivated\.|Invalid Username or Password\./)
    .waitFor(PATIENCE);
  await shoot(page, 'log-in-again-deactivated');
  await page.goBack();
  await ended.waitFor(PATIENCE);
  await ended.getByRole('button', { name: 'Remove from This Device' }).click();
  await notice.waitFor(PATIENCE);
  const toldLost = await notice.innerText();
  assert.match(toldLost, /Account Removed/);
  assert.ok(toldLost.includes('Dirac does not know whether its homeserver deleted it'), toldLost);
  await shoot(page, 'removed-notice');
  await notice.getByRole('button', { name: 'OK' }).click();
  await showsAccount(page, staysId);
  assert.equal((await storesOf(page, lostId)).slot, undefined);

  // The page gives up on the backend while the homeserver holds the
  // request, with the dialog open in a second tab: the first says it does
  // not know, the second that a deletion is under way, with nothing to ask. Once the homeserver
  // answers, the account goes from both.
  await addAccount(page, held);
  const heldId = await shownAccount(page);
  const second = await context.newPage();
  await second.goto(`${base}/`);
  await showsAccount(second, heldId);
  await openDeletion(page);
  await openDeletion(second);
  await page.evaluate(() => {
    globalThis.diracTestSilenceMs = 10_000;
  });
  gate.mode = 'hold';
  const answersBefore = gate.answers;
  await givePassword(page, held.password);
  const heldText = await notKnownSaid(page, 'underWay');
  assert.ok(heldText.includes("Dirac is still waiting for your homeserver's answer."), heldText);
  await page.evaluate(() => {
    delete globalThis.diracTestSilenceMs;
  });
  await shoot(page, 'dialog-not-known-under-way');
  // The second tab, its dialog open, learns of it from the backend's
  // record, and is offered nothing that would ask again.
  await underWayElsewhere(second, heldId);
  await shoot(second, 'second-tab-under-way');
  assert.equal(gate.answers - answersBefore, 1, 'the second tab sent the request');
  gate.mode = 'pass';
  gate.release();
  await showsAccount(page, staysId);
  await showsAccount(second, staysId);
  await eventually(async () => !(await storesOf(page, heldId)).slot, PATIENCE);
  assert.ok((await loginStatus(held)).status !== 200, 'the held deletion was not done');
  await second.close();
  if (await notice.isVisible()) await notice.getByRole('button', { name: 'OK' }).click();

  // Every page is closed between the homeserver's answer and the page's own
  // removal: the next start removes what is left, and says it was deleted.
  await addAccount(page, killed);
  const killedId = await shownAccount(page);
  const killedSlot = (await storesOf(page, killedId)).slot;
  await openDeletion(page);
  await page.evaluate((id) => {
    localStorage.setItem(`hiddenMedia${id}`, '["kept for the test"]');
  }, killedId);
  await givePassword(page, killed.password);
  // The pages close as soon as the homeserver answered: while the removal
  // shows, or once it was told, whichever comes first (the backend removes
  // it by itself at once).
  await Promise.race([
    page
      .getByText(`Your homeserver deleted ${killedId}. Removing it from this device…`)
      .first()
      .waitFor({ timeout: 120_000 }),
    notice.waitFor({ timeout: 120_000 }),
  ]);
  const toldBefore = await notice.isVisible();
  await Promise.all(context.pages().map((one) => one.close()));
  // The backend's workers go with the last page.
  await new Promise((resolve) => {
    setTimeout(resolve, 3_000);
  });
  const again = await context.newPage();
  again.on('pageerror', (error) => lines.push(`pageerror: ${error.message}`));
  again.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  await again.goto(`${base}/`);
  // Told at the start, from the note the backend kept with the removal,
  // unless the page that asked had told it already.
  const noticeAgain = again.getByTestId('session-left-notice');
  const toldAtStart = await noticeAgain
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  console.log(`killed: told ${toldAtStart ? 'at the start' : 'before the pages went'}`);
  assert.ok(toldAtStart || toldBefore, 'the deletion was never told');
  if (toldAtStart) {
    const toldAgain = await noticeAgain.innerText();
    assert.match(toldAgain, /Account Deleted/);
    assert.ok(toldAgain.includes(killedId), toldAgain);
    await shoot(again, 'deleted-at-start');
    await noticeAgain.getByRole('button', { name: 'OK' }).click();
  }
  await showsAccount(again, staysId);
  // Nothing the page kept of it stays, whichever process removed it.
  const keptOf = () =>
    again.evaluate((id) => Object.keys(localStorage).filter((key) => key.includes(id)), killedId);
  await eventually(async () => (await keptOf()).length === 0, PATIENCE).catch(async (error) => {
    console.log(`killed: kept ${JSON.stringify(await keptOf())}`);
    throw error;
  });
  assert.equal((await storesOf(again, killedId)).slot, undefined);
  assert.ok(
    !(await databases(again)).some((name) => name.startsWith(`dirac-${killedSlot}`)),
    'its stores are still here'
  );
  assert.ok(
    !(await appKeys(again)).some((key) => key.startsWith('unended/')),
    'credentials were kept'
  );

  // Every page is closed while the homeserver holds the request, which it
  // carries out after: the next start does not know whether the account was
  // deleted, says so before anything goes, and removes it only when asked.
  // A second tab with the dialog open is told one is under way, with
  // nothing to ask: both are then killed, and the next start still warns.
  await addAccount(again, cut);
  const cutId = await shownAccount(again);
  const twin = await context.newPage();
  await twin.goto(`${base}/`);
  await showsAccount(twin, cutId);
  await openDeletion(again);
  await openDeletion(twin);
  gate.mode = 'hold';
  await givePassword(again, cut.password);
  await eventually(async () => gate.held !== undefined, PATIENCE);
  await underWayElsewhere(twin, cutId);
  await Promise.all(context.pages().map((one) => one.close()));
  await new Promise((resolve) => {
    setTimeout(resolve, 3_000);
  });
  gate.mode = 'pass';
  gate.release();
  await eventually(async () => (await loginStatus(cut)).status !== 200, PATIENCE);
  const restarted = await context.newPage();
  restarted.on('pageerror', (error) => lines.push(`pageerror: ${error.message}`));
  restarted.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  await restarted.goto(`${base}/`);
  const cutEnded = restarted.locator('[data-testid="session-ended"][data-deletion="notKnown"]');
  await cutEnded.waitFor({ timeout: 120_000 });
  const cutText = await cutEnded.innerText();
  [
    `Dirac does not know whether ${cutId} was deleted.`,
    'Try logging in again. If it works, the account still exists.',
  ].forEach((words) => assert.ok(cutText.includes(words), cutText));
  await shoot(restarted, 'closed-while-asked');
  assert.ok((await storesOf(restarted, cutId)).slot, 'removed before anyone asked');
  await cutEnded.getByRole('button', { name: 'Remove from This Device' }).click();
  const cutNotice = restarted.getByTestId('session-left-notice');
  await cutNotice.waitFor(PATIENCE);
  assert.match(await cutNotice.innerText(), /Account Removed/);
  await cutNotice.getByRole('button', { name: 'OK' }).click();
  await showsAccount(restarted, staysId);
  assert.equal((await storesOf(restarted, cutId)).slot, undefined);

  // The account that stays was never touched.
  assert.equal((await loginStatus(stays)).status, 200);
  assert.ok((await storesOf(restarted, staysId)).slot, 'the other account lost its session');
};

/**
 * Where a provider manages the accounts (Matrix Authentication Service):
 * the dialog sends the user to the provider's page, says whether that page
 * offers deletion and to check that it shows this account, and once the
 * account is deleted on the provider's own page (which the suite drives,
 * signing in there) the app says it does not know
 * whether the account was deleted, sends the user to log in again first,
 * and removes the account only on the user's press. A page opened and
 * abandoned, followed by an unrelated sign-out (the runner ends the
 * account's sessions when the suite prints `kill-sessions-now: <user>`),
 * is told the same way, and logging in again finds the account there. The
 * other account goes on.
 */
const runProvider = async (page, context) => {
  const [stays, deleted, abandoned] = accounts;
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(stays.user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(stays.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  const staysId = await shownAccount(page);
  await addAccount(page, deleted);
  const deletedId = await shownAccount(page);
  const { slot } = await storesOf(page, deletedId);
  assert.ok(slot, `no session of ${deletedId}`);

  const button = (name) => page.getByRole('button', { name, exact: true });
  await openDeletion(page);
  const dialog = page.getByTestId('delete-account-dialog');
  // The homeserver is asked first; it has no such request, and the
  // provider's page is offered, with nothing asked and nothing changed.
  await shoot(page, 'provider-confirm');
  await button('Delete Account').click();
  await page.locator('[data-testid="delete-account-dialog"][data-phase="page"]').waitFor(PATIENCE);
  const said = await dialog.innerText();
  const metadata = await fetch(
    `${homeserver}/_matrix/client/unstable/org.matrix.msc2965/auth_metadata`
  ).then((response) => response.json());
  const { host } = new URL(metadata.account_management_uri ?? metadata.issuer);
  const offers = (metadata.account_management_actions_supported ?? []).includes(
    'org.matrix.account_deactivate'
  );
  console.log(`provider lists account_deactivate: ${offers}`);
  assert.ok(said.includes(`${deletedId} will be deleted on its homeserver, for good.`), said);
  assert.ok(
    said.includes(`You delete it on the page of ${host}. Check that it shows ${deletedId} first.`),
    said
  );
  await shoot(page, 'provider-page');
  // The rig's provider answers on http only: its pages open there.
  const asked = [];
  await context.route(`https://${host}/**`, (route) => {
    asked.push(route.request().url());
    return route.fulfill({
      status: 302,
      headers: { location: route.request().url().replace('https://', 'http://') },
    });
  });
  const opened = context.waitForEvent('page', PATIENCE);
  await button(`Continue on ${host}`).click();
  const window = await opened;
  await window.waitForLoadState();
  const where = new URL(asked[0]);
  const expected = offers ? 'org.matrix.account_deactivate' : 'org.matrix.profile';
  assert.equal(where.searchParams.get('action'), expected, where.href);
  console.log(`provider page: ${where.origin}${where.pathname}?action=${expected}`);
  await page.getByTestId('delete-account-page-opened').waitFor(PATIENCE);
  assert.ok(
    (await page.getByTestId('delete-account-page-opened').innerText()).includes(
      'Dirac cannot confirm a deletion made there.'
    )
  );
  await shoot(page, 'provider-page-opened');
  // Not before the provider closed it.
  assert.ok((await storesOf(page, deletedId)).slot, 'removed before the provider closed it');

  // The provider's own page deletes it: sign in there, Delete account, the
  // password, and its own choice to hide the messages.
  await window.locator('input[name="username"]').fill(deleted.user, PATIENCE);
  await window.locator('input[name="password"]').fill(deleted.password);
  await window.locator('button[type="submit"]').first().click();
  await window.getByRole('button', { name: 'Delete account' }).click(PATIENCE);
  const confirm = window.getByRole('dialog');
  assert.ok((await confirm.innerText()).includes(deletedId), 'the page shows another account');
  await confirm.locator('input[name="password"]').fill(deleted.password);
  await confirm.getByRole('button', { name: 'Delete account' }).click();
  await confirm.waitFor({ state: 'detached', ...PATIENCE });
  if (shots)
    await window.screenshot({ path: path.join(shots, `provider-deleted-there-${look}.png`) });
  await window.close();
  const refused = await loginStatus(deleted);
  console.log(
    `a login of the account deleted on the provider's page: ${refused.status} ${refused.errcode}`
  );
  assert.notEqual(refused.status, 200, 'the provider did not delete the account');
  const ended = page.locator('[data-testid="session-ended"][data-deletion="onProviderPage"]');
  await ended.waitFor({ timeout: 180_000 });
  const endedText = await ended.innerText();
  [
    `Dirac does not know whether ${deletedId} was deleted.`,
    "You opened your account provider's page to delete it",
    'Dirac cannot confirm a deletion made there.',
    'in no key backup, exported key file or other verified device',
  ].forEach((words) => assert.ok(endedText.includes(words), endedText));
  await shoot(page, 'provider-session-ended');
  await page.waitForTimeout(5_000);
  assert.ok((await storesOf(page, deletedId)).slot, 'removed without the press');
  await ended.getByRole('button', { name: 'Remove from This Device' }).click();
  const notice = page.getByTestId('session-left-notice');
  await notice.waitFor(PATIENCE);
  assert.match(await notice.innerText(), /Account Removed/);
  await shoot(page, 'provider-removed-notice');
  await notice.getByRole('button', { name: 'OK' }).click();
  await showsAccount(page, staysId);
  assert.equal((await storesOf(page, deletedId)).slot, undefined);
  assert.ok((await storesOf(page, staysId)).slot, 'the other account lost its session');

  // The page is opened and abandoned; later the account is signed out
  // elsewhere, for another reason. Dirac says it does not know, never that
  // the account was deleted, and logging in again finds it there.
  await addAccount(page, abandoned);
  const abandonedId = await shownAccount(page);
  await openDeletion(page);
  await button('Delete Account').click();
  await page.locator('[data-testid="delete-account-dialog"][data-phase="page"]').waitFor(PATIENCE);
  const openedAgain = context.waitForEvent('page', PATIENCE);
  await button(`Continue on ${host}`).click();
  await (await openedAgain).close();
  await page.getByTestId('delete-account-page-opened').waitFor(PATIENCE);
  await dialog.getByRole('button', { name: 'Close' }).click();
  console.log(`kill-sessions-now: ${abandoned.user}`);
  const signedOut = page.locator('[data-testid="session-ended"][data-deletion="onProviderPage"]');
  await signedOut.waitFor({ timeout: 180_000 });
  const signedOutText = await signedOut.innerText();
  assert.ok(signedOutText.includes(`Dirac does not know whether ${abandonedId} was deleted.`));
  assert.ok(!/was deleted by|Account Deleted|homeserver deleted/.test(signedOutText));
  await shoot(page, 'provider-abandoned-signed-out');
  await signedOut.getByRole('button', { name: 'Log In Again' }).click();
  const password = page.locator('input[name="passwordInput"]');
  await password.waitFor(PATIENCE);
  await password.fill(abandoned.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await showsAccount(page, abandonedId);
  await page.locator('[data-testid="session-ended"]').waitFor({ state: 'detached', ...PATIENCE });
  assert.ok((await storesOf(page, abandonedId)).slot, 'the account that lives was not kept');
  await shoot(page, 'provider-abandoned-logged-in');
  assert.ok((await storesOf(page, staysId)).slot, 'the other account lost its session');
};

const context = await browser.newContext({
  viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
  colorScheme,
  deviceScaleFactor: shots ? 2 : 1,
  isMobile: phone && browserName !== 'firefox',
  hasTouch: phone,
});
await context.route('**/config.json', (route) =>
  route.fulfill({
    json: {
      defaultHomeserver: 0,
      homeserverList: [gate.url],
      allowCustomHomeservers: false,
      hashRouter: { enabled: true, basename: '/' },
    },
  })
);
if (shots) await mkdir(shots, { recursive: true });
const page = await context.newPage();
page.on('pageerror', (error) => lines.push(`pageerror: ${error.message}`));
page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
await goOnUnverified(page);
try {
  if (provider) await runProvider(page, context);
  else await run(page, context);
  console.log(`delete account: ok (${look}${shots ? `, captures in ${shots}` : ''})`);
} catch (error) {
  console.error(lines.slice(-60).join('\n'));
  // What the open pages show, for a failure without captures too.
  await Promise.all(
    context.pages().map(async (one, index) => {
      const shown = await one
        .evaluate(() => ({
          account: document.documentElement.dataset.account,
          phases: [...document.querySelectorAll('[data-phase]')].map(
            (el) => /** @type {HTMLElement} */ (el).dataset.phase
          ),
          testIds: [...document.querySelectorAll('[data-testid]')]
            .map((el) => /** @type {HTMLElement} */ (el).dataset.testid)
            .filter((id) => /delete|session|teardown|deletion|notice/.test(id ?? '')),
          text: document.body.innerText.slice(0, 1500),
        }))
        .catch(() => undefined);
      console.error(`page ${index}: ${JSON.stringify(shown)}`);
      await one
        .screenshot({ path: path.join(shots ?? 'tmp', `failed-${index}-${look}.png`) })
        .catch(() => undefined);
    })
  );
  throw error;
} finally {
  await context.close();
  await browser.close();
  [proxy, recorder].forEach((server) => {
    server.closeAllConnections();
    server.close();
  });
}
