// A session that cannot be used any more is never signed out of the device
// by the app on its own: it waits for the user's press. Three causes, each
// with one account signed in through a proxy in front of the homeserver
// (`support/tokenGate.mjs`): the stored session cannot be read at start, the
// homeserver refuses the access token (as for a device signed out
// elsewhere), and the access token ran out and the refresh token is refused.
// In each, the page says so and waits; 30 seconds on and after a reload,
// the account's stores and its stored session are still on the device, the
// homeserver was never asked to end the session, and once the cause is gone
// the account opens again as it was. Under the notice the page tells what
// this device noted as the reason, from the note's fixed fields: the line on
// screen is the one the newest stored note of the account's slot gives, and
// a fourth cause, a token that ran out with no way to renew it, covers the
// remaining wording. It needs a homeserver and one account; see the README.
// `SESSION_ENDED_ONLY` names the cases to run.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff, png, say } from './support/homeserver.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';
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
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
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
        // Without the copy of the room list for the next start, which comes and
        // goes by itself (`first_screen.rs`) and holds nothing of its own.
        stores: names
          .filter((name) => name.startsWith(`dirac-${slot}`) && !name.endsWith('::first-screen'))
          .sort(),
      };
    },
    [userId, knownSlot]
  );

/** The newest note this device stored of why `slot` was shown as ended. */
const notedWhy = (page, slot) =>
  page.evaluate(async (wanted) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('dirac-app');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const stored = await new Promise((resolve, reject) => {
      const get = db.transaction('values').objectStore('values').get('diagnostics/why-ended');
      get.onsuccess = () => resolve(get.result);
      get.onerror = () => reject(get.error);
    });
    db.close();
    const notes = stored ? JSON.parse(stored) : [];
    return notes.filter((note) => note.slot === wanted).pop();
  }, slot);

const firstRefusal = (page, slot) =>
  page.evaluate(async (wanted) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('dirac-app');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const get = db
          .transaction('values')
          .objectStore('values')
          .get(`diagnostics/first-token-refusal/${wanted}`);
        get.onsuccess = () => resolve(get.result && JSON.parse(get.result));
        get.onerror = () => reject(get.error);
      });
    } finally {
      db.close();
    }
  }, slot);

/** `at` as the page writes it with the settings a new profile has. */
const recordedAt = (page, at) =>
  page.evaluate((ms) => {
    const date = new Date(ms);
    const month = date.toLocaleString('en-US', { month: 'short' });
    const hour = String(date.getHours() % 12 || 12).padStart(2, '0');
    const minute = String(date.getMinutes()).padStart(2, '0');
    const half = date.getHours() < 12 ? 'AM' : 'PM';
    return `${date.getDate()} ${month} ${date.getFullYear()} ${hour}:${minute} ${half}`;
  }, at);

/** The line each kind of note gives, without its time. */
const REASONS = {
  startFailed: 'Reason: Dirac could not start this account on this device (internal).',
  renewalRefused: 'Reason: your homeserver refused to renew this sign-in (HTTP 401).',
  newLogin: 'Reason: your homeserver asked for a new login for this session.',
  refused: "Reason: your homeserver no longer accepts this session's sign-in.",
};

/**
 * That the page tells the reason `expected` under its notice, as the newest
 * note stored for `slot` since `since` has it, and nothing else.
 */
const tellsWhy = async (page, slot, expected, since, what) => {
  const line = page.getByTestId('session-ended').getByTestId('session-ended-reason');
  await line.waitFor(PATIENCE);
  // The note is stored off the way of showing it, and a sync that goes on
  // asking may note the same again: the line follows the newest.
  const deadline = Date.now() + 30_000;
  let shown;
  let wanted;
  for (;;) {
    /* eslint-disable no-await-in-loop */
    const note = await notedWhy(page, slot);
    shown = await line.textContent();
    wanted =
      note && note.at >= since
        ? `${expected} Recorded ${await recordedAt(page, note.at)}.`
        : undefined;
    if (shown === wanted || Date.now() > deadline) break;
    await sleep(250);
    /* eslint-enable no-await-in-loop */
  }
  assert.ok(wanted, `${what}: no note was stored for the slot`);
  assert.equal(shown, wanted, `${what}: the line is not the stored note's`);
  assert.equal(await page.getByTestId('session-ended-reason').count(), 1, `${what}: one line`);
};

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

/** Leaves all of this context's app views, so the account worker restarts. */
const restartAccountWorker = async (page, slot) => {
  await page.goto(`${base}/config.json`);
  await eventually(
    () =>
      page.evaluate(async (wanted) => {
        const locks = await navigator.locks.query();
        return !locks.held.some(({ name }) => name === `dirac-worker:dirac-account-${wanted}`);
      }, slot),
    PATIENCE
  );
  await page.goto(`${base}/#/home/`);
};

/**
 * That the page shows the session as ended and waits, and that, left alone
 * for `LEFT_ALONE_MS` and after a reload, nothing of the account went.
 */
const waitsForTheUser = async (page, userId, before, what, reason, since, onReload) => {
  const ended = page.getByTestId('session-ended');
  await ended.waitFor(PATIENCE);
  await ended
    .getByText(/( has expired| on this device)\. Sign in again to continue\.$/)
    .waitFor(PATIENCE);
  await tellsWhy(page, before.slot, reason, since, what);
  const deadline = Date.now() + LEFT_ALONE_MS;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await page.getByTestId('teardown-unfinished').count(), 0, `${what}: signing out`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
  await ended.waitFor({ timeout: 1000 });
  assert.ok(
    await ended.getByRole('button', { name: 'Sign In Again' }).isEnabled(),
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
  await onReload?.('before');
  const reloaded = Date.now();
  if (onReload) await restartAccountWorker(page, before.slot);
  else await page.reload();
  await ended.waitFor(PATIENCE);
  // Noted anew by the start after the reload, and told as that.
  await tellsWhy(page, before.slot, reason, reloaded - 1000, `${what} after a reload`);
  await sleep(5000);
  assert.equal(await page.getByTestId('teardown-unfinished').count(), 0, `${what}: signing out`);
  await check('after a reload');
  await onReload?.('after');
};

/**
 * How a session refused for good is asked about again (ENDED_RECHECK_* in
 * backend/core/src/account/auth.rs): a first recheck `first` ms after the
 * refusal, each pause after it three times the one before, at most an hour.
 * `first` is 2 s after a refusal while the app runs, 30 s for a pair
 * refused already when the app started.
 */
const RECHECK_LONGEST_MS = 60 * 60_000;
const recheckPause = (first, nth) => Math.min(first * 3 ** nth, RECHECK_LONGEST_MS);

/**
 * The renewals in `times` are the one that was refused and the rechecks after
 * it, no more than the backoff allows in the time they took and none sooner
 * than it says: a refused pair sent again and again is the renewal loop.
 */
const renewedAsTheBackoffAllows = (times, first, what) => {
  assert.ok(times.length >= 1, `${what}: no renewal`);
  for (let i = 1; i < times.length; i += 1) {
    const gap = times[i] - times[i - 1];
    const pause = recheckPause(first, i - 1);
    // Timers in a worker run a little late, never early; the slack covers
    // the request's own trip.
    assert.ok(
      gap >= pause - 500,
      `${what}: recheck ${i} came ${gap} ms after the renewal before it; the backoff waits ${pause} ms`
    );
  }
};

const cases = {
  /** Reopening the app can look up what's on disk even without the profile endpoint. */
  profileUnavailable: async ({ page, gate, account, who, room }) => {
    await who.setAvatar(await who.upload(png(96, [60, 130, 190])));
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const picture = page.getByTestId('account-group').locator('img').first();
    const loaded = () =>
      picture
        .evaluate((img) => img instanceof HTMLImageElement && img.naturalWidth > 0, null, {
          timeout: 1000,
        })
        .catch(() => false);
    await eventually(loaded, PATIENCE);
    await page.goto(`${base}/config.json`);
    await sleep(3000);
    gate.mode = 'profileUnavailable';
    await page.goto(`${base}/#/home/`);
    await row(page, room).waitFor(PATIENCE);
    await eventually(loaded, { timeout: 10_000 });
  },

  /** One refused refresh must leave a session that the server takes on retry usable. */
  refreshRefusedOnce: async ({ page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const seenBefore = gate.seen.length;
    gate.mode = 'refuseRefreshOnce';
    const refreshCalls = () =>
      gate.seen.slice(seenBefore).filter((call) => /POST .*\/refresh$/.test(call));
    await eventually(() => refreshCalls().length >= 2 && gate.mode === 'pass', PATIENCE);
    // `waitForFunction` takes the promise of an async condition for a yes.
    await eventually(
      () =>
        page.evaluate(async (id) => {
          const path = '/src/app/state/backend.ts';
          const { startBackend } = await import(path);
          const backend = await startBackend();
          const summary = backend.accounts.get(id);
          return summary?.phase === 'ready' && !summary.attention && summary.sync === 'running';
        }, who.userId),
      PATIENCE
    );
    await page.getByTestId('session-ended').waitFor({ state: 'detached', ...PATIENCE });
    const message = 'A message sent after the session renewed';
    await who.send(room, message);
    await row(page, room).click(PATIENCE);
    await page.getByTestId('timeline').getByText(message, { exact: true }).waitFor(PATIENCE);
  },

  /**
   * What the homeserver had not taken when it ended the session is there once
   * the same user signs in again: it stands as failed, goes only when it is
   * sent again, and then in the order it was written.
   */
  reloginKeepsUnsent: async ({ page, gate, account, who, room }) => {
    await keepLinkPreviewsOff(page);
    await signIn(page, account);
    await row(page, room).first().click(PATIENCE);
    const timeline = page.getByTestId('timeline');
    gate.takesNothing = true;
    await say(page, 'Written first');
    const first = timeline.getByText('Written first', { exact: true });
    await first.waitFor(PATIENCE);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await chooser
    ).setFiles([{ name: 'plank.png', mimeType: 'image/png', buffer: png(64, [90, 120, 60]) }]);
    await page.getByTestId('upload-board').getByText('plank.png').waitFor(PATIENCE);
    await say(page, 'A caption');
    const caption = timeline.getByText('A caption', { exact: true });
    await caption.waitFor(PATIENCE);
    // The backend has it: nothing of it is the page's any more.
    await page.locator('[data-outbox-entry]').waitFor({ state: 'detached', ...PATIENCE });
    const token = JSON.parse((await kept(page, who.userId)).session).auth.access_token;
    const revoked = await fetch(`${homeserver}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.ok(revoked.ok, `the fixture could not end the app's session: ${revoked.status}`);

    await page
      .getByTestId('session-ended')
      .getByRole('button', { name: 'Sign In Again', exact: true })
      .click(PATIENCE);
    gate.takesNothing = false;
    const password = page.locator('input[name="passwordInput"]');
    await password.waitFor(PATIENCE);
    await password.fill(account.password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await row(page, room).first().click(PATIENCE);
    await first.waitFor(PATIENCE);
    await caption.waitFor(PATIENCE);
    const failed = timeline.locator('[data-send-state="failed"]');
    await failed.getByText(/^Failed to send/).waitFor(PATIENCE);
    assert.equal(await failed.count(), 1, 'the second waits for the first');
    const sent = async () =>
      (await who.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=50`)).chunk
        .filter((event) => event.type === 'm.room.message')
        .map((event) => event.content.body)
        .reverse();
    await sleep(5000);
    assert.deepEqual(await sent(), [], 'sent without the user');
    await failed.getByRole('button', { name: 'Retry' }).click();
    await eventually(async () => (await sent()).length >= 2, PATIENCE);
    await sleep(2000);
    assert.deepEqual(await sent(), ['Written first', 'A caption']);
    await timeline.locator('[data-send-state]').waitFor({ state: 'detached', ...PATIENCE });
  },

  /**
   * With a message not sent, logging out warns of it, and so does removing the
   * account once its session ended, which goes on when confirmed. Without one
   * neither does.
   */
  unsentIsWarnedOf: async ({ page, gate, account, who, room }) => {
    await keepLinkPreviewsOff(page);
    const leaving = page.getByTestId('logout-dialog');
    const warned = leaving.getByText('Unsent Messages', { exact: true });
    const askToLogOut = async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click(PATIENCE);
      await page.getByRole('button', { name: 'Log out', exact: true }).first().click(PATIENCE);
      await leaving.getByText('Log out of this account?').waitFor(PATIENCE);
      const warns = await warned.count();
      await leaving.getByRole('button', { name: 'Cancel' }).click();
      await leaving.waitFor({ state: 'detached', ...PATIENCE });
      await page.keyboard.press('Escape');
      return warns;
    };
    await signIn(page, account);
    await row(page, room).first().click(PATIENCE);
    assert.equal(await askToLogOut(), 0, 'warned with nothing to send');
    await row(page, room).first().click(PATIENCE);
    gate.takesNothing = true;
    await say(page, 'Never sent');
    await page.getByTestId('timeline').getByText('Never sent', { exact: true }).waitFor(PATIENCE);
    await page.locator('[data-outbox-entry]').waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await askToLogOut(), 1, 'the warning before logging out');

    const token = JSON.parse((await kept(page, who.userId)).session).auth.access_token;
    const revoked = await fetch(`${homeserver}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.ok(revoked.ok, `the fixture could not end the app's session: ${revoked.status}`);
    const card = page.getByTestId('session-ended');
    await card.waitFor(PATIENCE);
    await pressSettled(card.getByRole('button', { name: 'Remove from This Device' }), PATIENCE);
    const question = page.getByTestId('settings-question');
    await question.getByText('Remove Account from This Device?', { exact: true }).waitFor(PATIENCE);
    assert.equal((await kept(page, who.userId)).stores.length > 0, true, 'removed unasked');
    await pressSettled(question.getByRole('button', { name: 'Remove from This Device' }));
    await page
      .getByTestId('session-left-notice')
      .getByRole('button', { name: 'OK' })
      .click(PATIENCE);
    await page.waitForURL(/#\/login\//, PATIENCE);
    gate.takesNothing = false;
    await signIn(page, account);
    await row(page, room).first().waitFor(PATIENCE);
  },

  /** A replacement login retains the original slot, drafts and index. */
  reloginKeepsAccount: async ({ page, account, who, room }) => {
    await keepLinkPreviewsOff(page);
    const second = accounts[1];
    await who.setState(room, 'm.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' });
    await who.put(`/pushrules/global/override/${encodeURIComponent(room)}`, {
      conditions: [{ kind: 'event_match', key: 'room_id', pattern: room }],
      actions: [],
    });
    await signIn(page, account);
    const roomRow = page.locator(`[data-room-id="${room}"]:not([data-testid])`);
    await roomRow.waitFor(PATIENCE);
    const before = await kept(page, who.userId);
    const token = JSON.parse(before.session).auth.access_token;
    const known = await who.send(room, 'lighthouse');
    const readSearch = () =>
      page.evaluate(
        async ({ account, roomId }) => {
          const modulePath = '/src/app/state/backend.ts';
          const { startBackend } = await import(modulePath);
          const { client } = await startBackend();
          const filter = { rooms: [roomId], terms: 'lighthouse' };
          const count = await client.request('search.count', filter, account);
          const { results } = await client.request(
            'search.messages',
            { ...filter, limit: 10 },
            account
          );
          return { count: count.count, events: results.map(({ event }) => event.event_id) };
        },
        { account: who.userId, roomId: room }
      );
    await eventually(async () => (await readSearch()).count === 1, PATIENCE);
    const indexed = await readSearch();
    assert.deepEqual(indexed, { count: 1, events: [known] });
    await roomRow.click(PATIENCE);
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await composer.click(PATIENCE);
    await page.keyboard.insertText('Draft before replacing this device');
    const keys = [`hiddenMedia${who.userId}`, `roomNotificationOverrides${who.userId}`];
    await page.evaluate(
      ([hide, mxid]) => {
        localStorage.setItem(hide, JSON.stringify([`user:${mxid}`]));
      },
      [keys[0], who.userId]
    );
    await page.waitForFunction(
      ([key, roomId]) => JSON.parse(localStorage.getItem(key) ?? '{}')[roomId]?.muted === true,
      [keys[1], room],
      PATIENCE
    );
    const readSettings = () =>
      page.evaluate((names) => names.map((key) => localStorage.getItem(key)), keys);
    const settings = await readSettings();

    await page.getByTestId('add-account-tab').click(PATIENCE);
    const dialog = page.getByTestId('add-account');
    const login = async ({ user, password }) => {
      await dialog.locator('input[name="usernameInput"]').fill(user, PATIENCE);
      await dialog.locator('input[name="passwordInput"]').fill(password);
      await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
      await dialog.waitFor({ state: 'detached', ...PATIENCE });
    };
    await login(second);
    const groups = page.getByTestId('account-group');
    await groups.nth(1).waitFor(PATIENCE);
    const order = await groups.evaluateAll((elements) =>
      elements.map((el) => el.getAttribute('data-account'))
    );
    const other = order.find((mxid) => mxid !== who.userId);
    assert.ok(other, 'the second account is on the rail');
    const otherSession = await kept(page, other);
    const revoked = await fetch(`${homeserver}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.ok(revoked.ok, `the fixture could not end the app device: ${revoked.status}`);

    await page
      .locator(`[data-testid="account-group"][data-account="${who.userId}"]`)
      .getByTestId('account-home')
      .click(PATIENCE);
    await page
      .getByTestId('session-ended')
      .getByRole('button', { name: 'Sign In Again', exact: true })
      .click(PATIENCE);
    await dialog.waitFor(PATIENCE);
    assert.equal(
      (await kept(page, who.userId)).slot,
      before.slot,
      'opening login removed the slot'
    );
    await login(account);
    await groups.nth(1).waitFor(PATIENCE);
    assert.equal((await kept(page, who.userId)).slot, before.slot);
    assert.deepEqual(
      await groups.evaluateAll((elements) => elements.map((el) => el.getAttribute('data-account'))),
      order
    );
    assert.deepEqual(await readSettings(), settings, 'the account kept both preferences');
    assert.ok(
      (await kept(page, other, otherSession.slot)).session === otherSession.session,
      'the other account kept its session'
    );
    await roomRow.click(PATIENCE);
    assert.equal(await composer.innerText(), 'Draft before replacing this device');
    let after;
    await eventually(
      async () => {
        try {
          after = await readSearch();
          return true;
        } catch (error) {
          if (!/search index is (busy|opening)/i.test(String(error))) throw error;
          return false;
        }
      },
      { timeout: 15_000 }
    );
    assert.deepEqual(after, indexed, 'the first readable index still has the original match');
    // The replaced login keeps its keys and nothing else of the SDK's.
    const retiredAt = `dirac-${before.slot}:${JSON.parse(before.session).stores}`;
    const readRetired = () =>
      page.evaluate(async (key) => {
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open('dirac-app');
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        const value = await new Promise((resolve, reject) => {
          const get = db.transaction('values').objectStore('values').get(key);
          get.onsuccess = () => resolve(get.result);
          get.onerror = () => reject(get.error);
        });
        db.close();
        return value === undefined ? undefined : JSON.parse(value);
      }, `retained-stores/${before.slot}`);
    /** @type {{ logins: { userId: string, keeps: string }[] } | undefined} */
    let retired;
    /** @type {string[] | undefined} */
    let stores;
    await eventually(
      async () => {
        retired = await readRetired();
        stores = (await kept(page, who.userId)).stores.filter((name) =>
          name.startsWith(`${retiredAt}::`)
        );
        return retired?.logins?.[0]?.keeps === 'keys';
      },
      { timeout: 30_000 }
    ).catch(() => {
      throw new Error(`the replaced login was not trimmed: ${JSON.stringify({ retired, stores })}`);
    });
    assert.ok(retired && stores);
    assert.equal(retired.logins[0].userId, who.userId);
    // The crypto store (with its meta database, where one was made) alone.
    assert.deepEqual(
      stores.filter((name) => name !== `${retiredAt}::matrix-sdk-crypto-meta`),
      [`${retiredAt}::matrix-sdk-crypto`]
    );
  },

  /**
   * Sign In Again carries the room keys of the replaced device into the new
   * one, once the new one is verified under the identity the replaced one
   * trusted: a message whose key was in no backup is readable then, and the
   * replaced device's keys are deleted.
   */
  reloginCarriesKeys: async ({ page, account, who, room }) => {
    await keepLinkPreviewsOff(page);
    await who.setState(room, 'm.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' });
    await signIn(page, account);
    await page.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
    await page.getByTestId('recovery-tab').click();
    const setup = page.getByTestId('recovery-dialog');
    await setup.getByRole('button', { name: 'Continue' }).click();
    await setup.getByText('Show', { exact: true }).click(PATIENCE);
    const recoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
    await setup.getByRole('button', { name: 'Download', exact: true }).click();
    await setup.getByRole('button', { name: 'I Have Saved It' }).click();
    await setup.waitFor({ state: 'detached', ...PATIENCE });
    const roomRow = page.locator(`[data-room-id="${room}"]:not([data-testid])`);
    await roomRow.click(PATIENCE);
    const timeline = page.getByTestId('timeline');
    await say(page, 'Lantern oil for the night shift');
    await timeline.getByText('Lantern oil for the night shift', { exact: true }).waitFor(PATIENCE);
    await eventually(async () => {
      const version = await who.get('/room_keys/version').catch(() => undefined);
      return version && version.count > 0;
    }, PATIENCE);
    const before = await kept(page, who.userId);
    const retiredAt = `dirac-${before.slot}:${JSON.parse(before.session).stores}`;
    const token = JSON.parse(before.session).auth.access_token;
    const revoked = await fetch(`${homeserver}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.ok(revoked.ok, `the fixture could not end the app device: ${revoked.status}`);
    // Every backup goes: the message's key is on the replaced device alone.
    for (let i = 0; i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const version = await who.get('/room_keys/version').catch(() => undefined);
      if (!version) break;
      // eslint-disable-next-line no-await-in-loop
      await who.del(`/room_keys/version/${version.version}`);
    }

    await page
      .getByTestId('session-ended')
      .getByRole('button', { name: 'Sign In Again', exact: true })
      .click(PATIENCE);
    const dialog = page.getByTestId('add-account');
    await dialog.locator('input[name="usernameInput"]').fill(account.user, PATIENCE);
    await dialog.locator('input[name="passwordInput"]').fill(account.password);
    await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    const keysOf = async () =>
      (await kept(page, who.userId)).stores.filter((name) => name.startsWith(`${retiredAt}::`));

    // Unverified, the new device is given nothing, and the keys stay.
    const keyInput = page.getByTestId('recovery-dialog').locator('input[name="keyInput"]');
    const verifyTab = page.locator('[data-testid="recovery-tab"][data-need="verify"]');
    await keyInput.or(verifyTab).first().waitFor(PATIENCE);
    await sleep(10_000);
    assert.deepEqual(
      (await keysOf()).filter((name) => name !== `${retiredAt}::matrix-sdk-crypto-meta`),
      [`${retiredAt}::matrix-sdk-crypto`],
      'the replaced keys are kept while the new device is not verified'
    );

    if (!(await keyInput.isVisible())) await verifyTab.click(PATIENCE);
    await keyInput.fill(recoveryKey, PATIENCE);
    await page
      .getByTestId('recovery-dialog')
      .getByRole('button', { name: 'Verify', exact: true })
      .click();
    const completed = page.locator('[data-testid="recovery-dialog"][data-phase="done"]');
    await completed.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
    await completed.getByRole('button', { name: 'Done', exact: true }).click();
    await roomRow.click(PATIENCE);
    await timeline
      .getByText('Lantern oil for the night shift', { exact: true })
      .waitFor({ timeout: 120_000 });
    /** @type {string[]} */
    let left = [];
    await eventually(
      async () => {
        left = await keysOf();
        return left.length === 0;
      },
      { timeout: 60_000 }
    ).catch(() => {
      throw new Error(`the carried keys were not deleted: ${JSON.stringify(left)}`);
    });
  },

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
    const since = Date.now() - 1000;
    await page.goto(`${base}/#/home/`);
    await waitsForTheUser(
      page,
      who.userId,
      { ...before, session: '{"not a session' },
      'unreadable',
      REASONS.startFailed,
      since
    );
    // Said as what it is: this device could not start it, not that its
    // homeserver ended it.
    await page
      .getByTestId('session-ended')
      .getByText(
        /^Dirac couldn’t open the data for .+ on this device\. Sign in again to continue\.$/
      )
      .waitFor(PATIENCE);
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
    // A session that can renew its token tries, and is refused that too.
    const renews = String(before.session).includes('"refresh_token":"');
    const since = Date.now() - 1000;
    gate.mode = 'refuseToken';
    await waitsForTheUser(
      page,
      who.userId,
      before,
      'refused',
      renews ? REASONS.renewalRefused : REASONS.refused,
      since
    );
    assert.equal(gate.seen.filter((s) => /\/logout(\/all)?$/.test(s)).length, 0, 'logged out');
    gate.mode = 'pass';
    await restartAccountWorker(page, before.slot);
    await row(page, room).waitFor(PATIENCE);
  },

  /** The access token ran out and the refresh token is refused. */
  refreshRefused: async ({ page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const before = await kept(page, who.userId);
    assert.ok(String(before.session).includes('"refresh_token":"'), 'no refresh token');
    const since = Date.now() - 1000;
    const renewals = (from) =>
      gate.times.filter((at, i) => at >= from && /^POST .*\/refresh$/.test(gate.seen[i]));
    const refusedFrom = Date.now();
    let first;
    let restarted;
    gate.mode = 'refuseRefresh';
    await waitsForTheUser(
      page,
      who.userId,
      before,
      'refresh refused',
      REASONS.renewalRefused,
      since,
      async (when) => {
        const noted = await firstRefusal(page, before.slot);
        assert.equal(noted?.errcode, 'M_UNKNOWN_TOKEN');
        assert.equal(noted.refreshReplyStatus, 401);
        assert.equal(noted.refreshReplyErrcode, 'M_UNKNOWN_TOKEN');
        assert.equal(noted.softLogout, false);
        assert.ok(noted.at >= since);
        if (when === 'before') {
          // The refused renewal, then rechecks while the session shows as
          // ended (a homeserver failing may refuse a pair it takes again).
          const times = renewals(refusedFrom);
          assert.ok(times.length >= 2, 'the refused session was never asked about again');
          renewedAsTheBackoffAllows(times, 2000, 'while it runs');
          first = noted;
          restarted = Date.now();
        } else {
          // The start after the restart renews once; its first recheck
          // comes 30 s later.
          const times = renewals(restarted);
          renewedAsTheBackoffAllows(times, 30_000, 'after a restart');
          assert.deepEqual(noted, first, 'the first refusal was overwritten');
        }
      }
    );
    assert.equal(gate.seen.filter((s) => /\/logout(\/all)?$/.test(s)).length, 0, 'logged out');
    gate.mode = 'pass';
    await restartAccountWorker(page, before.slot);
    await row(page, room).waitFor(PATIENCE);
  },

  /** The access token ran out, and the session has nothing to renew it with. */
  tokenExpired: async ({ page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    const before = await kept(page, who.userId);
    assert.ok(!String(before.session).includes('"refresh_token":"'), 'a refresh token');
    const since = Date.now() - 1000;
    gate.mode = 'expireToken';
    await waitsForTheUser(page, who.userId, before, 'expired', REASONS.newLogin, since);
    await page
      .getByTestId('session-ended')
      .getByText(/^Your session for .+ has expired\. Sign in again to continue\.$/)
      .waitFor(PATIENCE);
    assert.equal(gate.seen.filter((s) => /\/logout(\/all)?$/.test(s)).length, 0, 'logged out');
    gate.mode = 'pass';
    await restartAccountWorker(page, before.slot);
    await row(page, room).waitFor(PATIENCE);
  },

  /**
   * The homeserver says for a while that the access token ran out. Meanwhile
   * the app only asks now and then whether it is so, and nothing else; then
   * the session goes on by itself.
   */
  expiredByMistake: async ({ page, gate, account, who, room }) => {
    await signIn(page, account);
    await row(page, room).waitFor(PATIENCE);
    gate.mode = 'expireToken';
    await page.getByTestId('session-ended').waitFor(PATIENCE);
    // What was on its way ends.
    await sleep(3000);
    const from = gate.seen.length;
    await sleep(15_000);
    const asked = gate.seen.slice(from).filter((one) => !one.startsWith('OPTIONS '));
    assert.ok(asked.length <= 2, `asked ${asked.length} times: ${asked.join(', ')}`);
    assert.deepEqual(
      asked.filter((one) => !/^GET .*\/account\/whoami$/.test(one)),
      [],
      'asked for something else'
    );
    gate.mode = 'pass';
    await page.getByTestId('session-ended').waitFor({ state: 'detached', timeout: 90_000 });
    const message = 'A message sent after the mistake';
    await who.send(room, message);
    await row(page, room).click(PATIENCE);
    await page.getByTestId('timeline').getByText(message, { exact: true }).waitFor(PATIENCE);
  },
};

const only = process.env.SESSION_ENDED_ONLY?.split(',');
const failures = [];
try {
  for (const [name, runCase] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    if (name === 'reloginCarriesKeys' && accounts.length < 3) {
      console.log('skipped: reloginCarriesKeys requires three disposable accounts');
      continue;
    }
    if (name === 'reloginKeepsAccount' && accounts.length < 2) {
      console.log('skipped: reloginKeepsAccount requires two disposable accounts');
      continue;
    }
    const lines = [];
    // eslint-disable-next-line no-await-in-loop
    const gate = await tokenGate(homeserver, {
      refreshTokens: name === 'refreshRefused',
      noRefreshTokens: name === 'tokenExpired' || name === 'expiredByMistake',
      renewable: name === 'refreshRefusedOnce',
    });
    // eslint-disable-next-line no-await-in-loop
    const { context, page } = await newContext(gate.url, lines);
    try {
      // Recovery set up on an account changes every later sign-in of it.
      const account = name === 'reloginCarriesKeys' ? accounts[2] : accounts[0];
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
