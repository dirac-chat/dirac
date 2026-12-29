// Editing a message that is still on its way, in the real app against a real
// homeserver. The sender reaches the homeserver through a proxy that holds
// the message's send back. Up in the empty composer right after sending
// opens that message, not the one before it; the edit saved while the send
// is held shows at once, and the message never shows its first text again,
// under the same row, while the send goes and the edit follows it. The other
// side gets the edited text. The same with the send failing once and tried
// again, with the page reloaded while the homeserver has the message but
// the app does not know it yet (sending it again gives back the message as
// first sent: the edit must still follow it), and in an encrypted room,
// where the other side is Dirac too. Last, the page is reloaded once a sync
// brought the message and while every answer to its send is held: it shows
// once, as it did before, also with an edit. It needs what the `app` suite
// needs.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { holdRequests, matrixProxy } from './support/matrixProxy.mjs';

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

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const createRoom = async (name, encrypted) => {
  const room = await me.createRoom({
    name,
    preset: 'private_chat',
    invite: [friend.userId],
    ...(encrypted && {
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
      ],
    }),
  });
  await friend.join(room);
  return room;
};
const plain = await createRoom('Plans', false);
await me.send(plain, 'an older message of mine');
const secret = await createRoom('Secrets', true);

// The next message the proxy sees is held: its request before the
// homeserver has it ('request'), the same then refused once with an error
// that leaves open whether it arrived ('fail'), or the homeserver's answer
// once it has it ('answer'), also each time it is sent again ('answers').
/** @type {{ kind: 'request' | 'fail' | 'answer' | 'answers', gate: ReturnType<typeof holdRequests>, taken: () => void } | undefined} */
let armed;
/** When a held answer went on, and the page was reloaded and loaded. */
/** @type {Record<string, number>} */
const times = {};
const heldAnswers = new Map();
const isMessageSend = (method, url) =>
  method === 'PUT' && /\/send\/m\.room\.(message|encrypted)\//.test(url.pathname);
const proxy = await matrixProxy(
  homeserver,
  async (method, url) => {
    if (!armed || !isMessageSend(method, url)) return undefined;
    const hold = armed;
    armed = undefined;
    hold.taken();
    if (hold.kind === 'answer' || hold.kind === 'answers') {
      heldAnswers.set(url.pathname, { until: hold.gate.pending, again: hold.kind === 'answers' });
      return undefined;
    }
    await hold.gate.pending;
    return hold.kind === 'fail'
      ? { status: 502, body: { errcode: 'M_UNKNOWN', error: 'Bad gateway, by the test' } }
      : undefined;
  },
  async (method, url) => {
    const held = heldAnswers.get(url.pathname);
    if (!held || !isMessageSend(method, url)) return;
    if (!held.again) heldAnswers.delete(url.pathname);
    await held.until;
    times.answered = Date.now();
  }
);
const arm = (kind) => {
  const gate = holdRequests();
  let taken = () => {};
  const takenNow = new Promise((resolve) => {
    taken = () => resolve(undefined);
  });
  armed = { kind, gate, taken };
  return { gate, taken: takenNow };
};

// Every change of the page notes the rows that say "ready", with their item
// IDs: a row that showed its first text again, or left, or came back under
// another ID, is in the notes.
const record = () => {
  const notes = [];
  /** @type {any} */ (window).readyNotes = notes;
  const look = () => {
    const rows = [...document.querySelectorAll('[data-item-id]')].filter((row) =>
      row.textContent?.includes('ready')
    );
    notes.push(
      rows.map((row) => ({ id: row.getAttribute('data-item-id'), text: row.textContent }))
    );
  };
  new MutationObserver(look).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
  });
};

const signIn = async (account, server) => {
  const context = await browser.newContext();
  await context.addInitScript(record);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/#/login/${encodeURIComponent(server)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return page;
};

/** What the other side reads of the message that first said `first`. */
const readByFriend = async (room, first) => {
  const events = await friend.latest(room, 30);
  const original = events.find(
    (event) => event.sender === me.userId && event.content?.body === first
  );
  const anyEdited = events.find(
    (event) =>
      event.sender === me.userId &&
      event.content?.['m.relates_to']?.rel_type !== 'm.replace' &&
      event.content?.body?.startsWith('final')
  );
  const target = original ?? anyEdited;
  if (!target) return undefined;
  const edit = events.find(
    (event) =>
      event.content?.['m.relates_to']?.rel_type === 'm.replace' &&
      event.content['m.relates_to'].event_id === target.event_id
  );
  return edit?.content?.['m.new_content']?.body ?? target.content?.body;
};

/** The notes taken since the save of `final`: what the row showed. */
const notesSince = async (page, final) => {
  const notes = await page.evaluate(() => /** @type {any} */ (window).readyNotes);
  const start = notes.findIndex((rows) => rows.some((row) => row.text.includes(final)));
  assert.ok(start >= 0, `"${final}" never showed`);
  return notes.slice(start);
};

/**
 * Sends `first`, edits it to `final` with the up arrow while the proxy holds
 * it as `kind` says, and waits for the other side to read `final`
 * (`received`) and for the sender's row to show the edit back.
 */
const sendAndEdit = async (page, room, first, final, kind, received, between) => {
  const timeline = page.getByTestId('timeline');
  const row = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const inline = timeline.locator('[data-slate-editor]');
  const { gate, taken } = arm(kind);
  await composer.click();
  await page.keyboard.type(first);
  await page.keyboard.press('Enter');
  await taken;
  // Up as soon as the message shows, while it is on its way.
  await row(first).waitFor(PATIENCE);
  await page.keyboard.press('ArrowUp');
  await inline.waitFor(PATIENCE);
  assert.equal(await inline.innerText(), first);
  const id = await row(first).getAttribute('data-item-id');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(final);
  await page.keyboard.press('Enter');
  await inline.waitFor({ state: 'detached', ...PATIENCE });
  // Shown at once, before the homeserver has the message.
  await row(final).waitFor({ timeout: 5_000 });
  assert.equal(await row(final).getAttribute('data-item-id'), id);
  await between?.(gate);
  gate.release();
  await received();
  // The sender's row is the edited message the homeserver has.
  await eventually(async () => (await row(final).innerText()).includes('edited'), PATIENCE).catch(
    async (error) => {
      // Seen once without its mark, and not since: what the homeserver has
      // then, what the row shows, and when the page was loaded.
      const events = (await friend.latest(room, 6)).map((event) => ({
        id: event.event_id,
        body: event.content?.body,
        relation: event.content?.['m.relates_to'],
        replaced: !!event.unsigned?.['m.relations']?.['m.replace'],
        at: event.origin_server_ts,
      }));
      console.log('the edit has no mark:', await row(final).allInnerTexts());
      console.log(JSON.stringify({ events, times }, null, 1));
      throw error;
    }
  );
  // The mark shows before the edit is sent. Sent only after the next one is
  // armed, the edit would be held in the place of the next message.
  if (room === plain) {
    await eventually(
      async () =>
        (
          await friend.latest(room, 6)
        ).some((event) => event.content?.['m.new_content']?.body === final),
      PATIENCE
    );
  }
  return id;
};

/** No note after the save of `final` shows `first`, or the row gone or under another ID. */
const checkNoFlash = async (page, first, final, id) => {
  (await notesSince(page, final)).forEach((rows) => {
    const mine = rows.filter((row) => row.text.includes(final) || row.text.includes(first));
    assert.equal(mine.length, 1, `the message's row left or doubled: ${JSON.stringify(rows)}`);
    assert.ok(!mine[0].text.includes(first), `"${first}" showed again: ${mine[0].text}`);
    if (id) assert.equal(mine[0].id, id, 'the row changed its item ID');
  });
};

try {
  const page = await signIn(accounts[0], proxy.url);
  const peer = await signIn(accounts[1], homeserver);
  const open = async (who, room, name) => {
    await who.locator(`[data-room-id="${room}"]`).getByText(name, { exact: true }).click(PATIENCE);
    await who.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
  };
  await open(page, plain, 'Plans');
  await page
    .getByTestId('timeline')
    .locator('[data-item-id]')
    .filter({ hasText: 'an older message of mine' })
    .waitFor(PATIENCE);

  // Held before the homeserver has it.
  const readPlain = (first, final) => () =>
    eventually(async () => (await readByFriend(plain, first)) === final, PATIENCE);
  let id = await sendAndEdit(
    page,
    plain,
    'draft A ready',
    'final A ready',
    'request',
    readPlain('draft A ready', 'final A ready')
  );
  await checkNoFlash(page, 'draft A ready', 'final A ready', id);
  console.log('edit-echo: an edit of a message on its way shows at once and follows it');

  // Refused once, then sent again by the app.
  id = await sendAndEdit(
    page,
    plain,
    'draft B ready',
    'final B ready',
    'fail',
    readPlain('draft B ready', 'final B ready')
  );
  await checkNoFlash(page, 'draft B ready', 'final B ready', id);
  console.log('edit-echo: the edit survives a failed send that is tried again');

  // The homeserver has the message, the app never learns it before the
  // page reloads: sent again, the homeserver answers with the message as
  // first sent, and the edit, kept across the reload, follows it.
  await sendAndEdit(
    page,
    plain,
    'draft C ready',
    'final C ready',
    'answer',
    readPlain('draft C ready', 'final C ready'),
    async () => {
      // The homeserver has it, or it would go out once, edited, without a mark.
      await eventually(
        async () =>
          (await friend.latest(plain, 6)).some((e) => e.content?.body === 'draft C ready'),
        PATIENCE
      );
      times.reload = Date.now();
      await page.reload();
      times.loaded = Date.now();
      await open(page, plain, 'Plans');
      await page
        .getByTestId('timeline')
        .locator('[data-item-id]')
        .filter({ hasText: 'final C ready' })
        .waitFor(PATIENCE);
    }
  );
  await checkNoFlash(page, 'draft C ready', 'final C ready');
  console.log('edit-echo: the edit survives a reload while its message is on its way');

  // Encrypted: the other side, Dirac too, shows the edited text.
  await open(page, secret, 'Secrets');
  await open(peer, secret, 'Secrets');
  id = await sendAndEdit(page, secret, 'draft D ready', 'final D ready', 'request', () =>
    peer
      .getByTestId('timeline')
      .locator('[data-item-id]')
      .filter({ hasText: 'final D ready' })
      .waitFor(PATIENCE)
  );
  await checkNoFlash(page, 'draft D ready', 'final D ready', id);
  console.log('edit-echo: an edit of an encrypted message on its way reaches the other side');

  // A sync brought the message, its send is not answered, and the page is
  // reloaded: the timeline has it from the homeserver and from the queue.
  const reloadUnanswered = async (room, name, text) => {
    await page.waitForTimeout(2_000);
    await page.reload();
    await open(page, room, name);
    await page
      .getByTestId('timeline')
      .locator('[data-item-id]')
      .filter({ hasText: text })
      .first()
      .waitFor(PATIENCE);
    // The queue's one comes after the homeserver's, if it comes.
    await page.waitForTimeout(3_000);
  };
  // eslint-disable-next-line no-restricted-syntax
  for (const [room, name, text] of [
    [secret, 'Secrets', 'once E ready'],
    [plain, 'Plans', 'once F ready'],
  ]) {
    /* eslint-disable no-await-in-loop */
    await open(page, room, name);
    const { gate, taken } = arm('answers');
    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await taken;
    await reloadUnanswered(room, name, text);
    gate.release();
    await page.waitForTimeout(2_000);
    await checkNoFlash(page, 'no other text', text);
    const row = page.getByTestId('timeline').getByText(text, { exact: true });
    assert.equal(await row.count(), 1, `"${text}" once it was answered`);
    /* eslint-enable no-await-in-loop */
  }
  console.log('edit-echo: a message shows once after a reload before its answer');

  await open(page, secret, 'Secrets');
  await sendAndEdit(
    page,
    secret,
    'draft G ready',
    'final G ready',
    'answers',
    () =>
      peer
        .getByTestId('timeline')
        .locator('[data-item-id]')
        .filter({ hasText: 'final G ready' })
        .waitFor(PATIENCE),
    () => reloadUnanswered(secret, 'Secrets', 'final G ready')
  );
  await checkNoFlash(page, 'draft G ready', 'final G ready');
  console.log('edit-echo: so does one that was edited before the reload');

  assert.deepEqual(errors, []);
  console.log('edit-echo: passed');
} finally {
  armed?.gate.release();
  proxy.close();
  await browser.close();
}
