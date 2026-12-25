// The notification of an encrypted message whose key comes late, in the real
// app against a real homeserver: two people with Dirac in a browser of their
// own, in an encrypted direct chat. The reader reaches the homeserver through
// a gate that holds the message keys. The message is told as "Encrypted
// message", and once its key comes its text takes that place in the same
// notification, with no second sound. One deleted before its key comes is
// taken down and never shows its text. It needs what the `app` suite needs,
// and two accounts that have never used encryption.
//
// The browser's notifications and sounds are replaced by recorders, so the
// suite sees what the app asks for without a notification service.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff, say } from './support/homeserver.mjs';
import { holdRequests } from './support/matrixProxy.mjs';
import { syncGate } from './support/syncGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page[]} */
const pages = [];

// While `held` is set, every answer that carries to-device messages waits.
/** @type {ReturnType<typeof holdRequests> | undefined} */
let held;
let heldAnswers = 0;
const gate = await syncGate(homeserver, {
  waitForEncryptionAnswer: (body) => {
    if (!held || !body.extensions?.to_device?.events?.length) return undefined;
    heldAnswers += 1;
    return held.pending;
  },
});

/** A browser of its own for an account, with its notifications recorded. */
const signIn = async (account, server) => {
  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [server],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  await context.addInitScript(() => {
    const test = /** @type {any} */ (window);
    test.testNotifications = [];
    test.testSounds = [];
    class RecordedNotification {
      static permission = 'granted';

      static requestPermission = async () => 'granted';

      constructor(title, options) {
        Object.assign(this, { title, ...options });
        test.testNotifications.push(this);
        queueMicrotask(() => /** @type {any} */ (this).onshow?.(new Event('show')));
      }

      close() {
        this.closed = true;
      }
    }
    window.Notification = /** @type {any} */ (RecordedNotification);
    HTMLMediaElement.prototype.play = function play() {
      test.testSounds.push(this.currentSrc || this.querySelector('source')?.src || '');
      return Promise.resolve();
    };
  });
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(server)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return page;
};

/** Sets recovery up, which signs the device: only then do others trust it. */
const setUpRecovery = async (page) => {
  await page.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await page.getByTestId('recovery-tab').click();
  const setup = page.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByRole('button', { name: 'Download', exact: true }).click(PATIENCE);
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const chat = await friend.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await me.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  await friend.setAccountData('m.direct', { [me.userId]: [chat] });

  const reader = await signIn(accounts[0], gate.url);
  await setUpRecovery(reader);
  await reader.locator(`[data-room-id="${chat}"]`).first().waitFor(PATIENCE);
  const writer = await signIn(accounts[1], homeserver);
  await setUpRecovery(writer);
  await writer.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await writer.locator('[data-editable-name="RoomInput"]').waitFor(PATIENCE);

  const recorded = () =>
    reader.evaluate(() => {
      const test = /** @type {any} */ (window);
      return {
        sounds: test.testSounds.length,
        shown: test.testNotifications.map(({ title, body, tag, silent, closed }) => ({
          title,
          body,
          tag,
          silent,
          closed: closed === true,
        })),
      };
    });
  /** Writes, and gives the ID of the event the homeserver got. */
  const write = async (text) => {
    const before = (await friend.latest(chat))[0]?.event_id;
    await say(writer, text);
    const sent = await eventually(async () => {
      const [newest] = await friend.latest(chat);
      return newest?.event_id !== before && newest?.type === 'm.room.encrypted' && newest;
    }, PATIENCE);
    return sent.event_id;
  };
  const of = async (eventId) =>
    (await recorded()).shown.filter(({ tag }) => tag === `${me.userId}:${eventId}`);
  const texts = (shown) => shown.map(({ body }) => body);

  // The keys of the chat stay away: the message is told sealed, one time,
  // and nothing of it shows. Deleted before its key is here, it goes.
  held = holdRequests();
  const regret = await write('never mind this one');
  await eventually(async () => (await of(regret)).length > 0, PATIENCE);
  assert.ok(heldAnswers > 0, 'no key was held: the suite proves nothing');
  assert.deepEqual(texts(await of(regret)), ['Encrypted message']);
  assert.deepEqual(
    (await of(regret)).map(({ closed }) => closed),
    [false]
  );
  await friend.put(
    `/rooms/${encodeURIComponent(chat)}/redact/${encodeURIComponent(regret)}/regret-${Date.now()}`,
    {}
  );
  await eventually(async () => (await of(regret)).every(({ closed }) => closed), PATIENCE);

  // Another one, whose key comes: the text takes the place of "Encrypted
  // message" in the same notification, silently. The deleted one stays gone.
  const kept = await write('meet at the gate');
  await eventually(async () => (await of(kept)).length > 0, PATIENCE);
  assert.deepEqual(texts(await of(kept)), ['Encrypted message']);
  await reader.waitForTimeout(1000);
  const { sounds } = await recorded();
  held.release();
  held = undefined;
  await eventually(async () => (await of(kept)).length > 1, PATIENCE);
  await reader.waitForTimeout(3000);
  const told = await of(kept);
  assert.deepEqual(texts(told), ['Encrypted message', 'meet at the gate']);
  assert.equal(told[1].silent, true);
  assert.equal(told[1].closed, false);
  assert.deepEqual(texts(await of(regret)), ['Encrypted message']);
  assert.equal((await recorded()).sounds, sounds, 'a second sound for the same message');

  // With its key here, a message is told with its text at once.
  const plain = await write('and one more');
  await eventually(async () => (await of(plain)).length > 0, PATIENCE);
  assert.deepEqual(texts(await of(plain)), ['and one more']);

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browserName, heldAnswers, sealedThenRead: true }));
};

try {
  await run();
} catch (error) {
  // What the pages showed when a step failed says more than the failure.
  for (const page of pages) {
    // eslint-disable-next-line no-await-in-loop
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['PAGE', page.url(), text.slice(0, 800)].join(': '));
  }
  const state = await pages[0]
    ?.evaluate(() => JSON.stringify(/** @type {any} */ (window).testNotifications))
    .catch(() => undefined);
  console.error(['RECORDED', state].join(': '));
  console.error(['ERRORS', JSON.stringify(errors)].join(': '));
  console.error(['CONSOLE', ...consoleLines.slice(-15).map((l) => l.slice(0, 300))].join(' | '));
  throw error;
} finally {
  held?.release();
  await browser.close();
  gate.close();
}
