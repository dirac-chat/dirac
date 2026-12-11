// A direct chat open at its newest message, in a window in use, is read with
// every message that comes: the receipt goes out at once, and nothing of the
// chat stays unread. Other clients read the chat before and left receipts of
// every kind, and what comes cannot be decrypted, so that the homeserver is
// asked for its counts. Mark as Read that the homeserver refuses says so and
// is tried again from there. It needs what the `app` suite needs; see the
// README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account || !peer) {
  console.log('skipped: this suite needs a homeserver and two test accounts');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const name = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[name]
  ? await engines[name].launch()
  : await chromium.launch({ channel: name });
const patience = { timeout: 60_000 };
/** From a message on screen to its receipt on the way, at most. */
const AT_ONCE = 500;
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const me = await device(homeserver, account);
const friend = await device(homeserver, peer);
const roomId = await friend.createRoom({
  invite: [me.userId],
  is_direct: true,
  preset: 'trusted_private_chat',
  initial_state: [
    {
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    },
  ],
});
await me.join(roomId);
await me.setAccountData('m.direct', {
  ...(await me.getAccountData('m.direct').catch(() => ({}))),
  [friend.userId]: [roomId],
});
const sealed = (root) => ({
  algorithm: 'm.megolm.v1.aes-sha2',
  ciphertext: 'AwgAEnACgAkLmt6qF84IK',
  device_id: 'ELSEWHERE',
  sender_key: 'c2VuZGVy',
  session_id: 'a-session-nobody-has',
  ...(root ? { 'm.relates_to': { rel_type: 'm.thread', event_id: root } } : {}),
});
const write = (who, root) => who.sendEvent(roomId, 'm.room.encrypted', sealed(root));
const receipt = (kind, eventId, body) =>
  me.post(
    `/rooms/${encodeURIComponent(roomId)}/receipt/${kind}/${encodeURIComponent(eventId)}`,
    body
  );
let last;
for (let index = 0; index < 30; index += 1) {
  // eslint-disable-next-line no-await-in-loop
  last = await write(index % 3 === 0 ? me : friend);
}
const root = last;
await receipt('m.read', await write(friend, root), { thread_id: root });
for (let index = 0; index < 60; index += 1) {
  // eslint-disable-next-line no-await-in-loop
  last = await write(friend);
}
await receipt('m.read.private', last, {});
await receipt('m.read', last, { thread_id: 'main' });
await receipt('m.read', last, {});

const reads = [];
let refuse = false;
const proxy = await matrixProxy(homeserver, async (method, url) => {
  if (method !== 'POST' || !/\/(read_markers|receipt\/.*)$/.test(url.pathname)) return undefined;
  if (!decodeURIComponent(url.pathname).includes(roomId)) return undefined;
  if (refuse) {
    return { status: 403, body: { errcode: 'M_FORBIDDEN', error: 'Test refusal' } };
  }
  reads.push(performance.now());
  return undefined;
});

const faults = [];
try {
  const page = await browser.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  const entry = page.locator(`[data-room-id="${roomId}"]`).first();
  await entry.waitFor(patience);
  await entry.click();
  const rows = page.getByTestId('timeline').locator('[data-item-id]');
  await rows.last().waitFor(patience);
  // A sign-in can open a dialog of its own (about the account's keys).
  await pause(3000);
  const dialogs = page.locator('#portalContainer > *');
  if (await dialogs.count()) {
    console.log(`closing: ${(await dialogs.first().innerText()).slice(0, 80)}`);
    await page.keyboard.press('Escape');
  }
  // The user writes there: the pointer is off the row, whose badge shows.
  await page.locator('[data-editable-name="RoomInput"]').click();
  const badge = entry.getByTestId('unread-badge');
  const lastRow = () => rows.last().getAttribute('data-item-id');
  await pause(5000);

  for (let round = 0; round < 6; round += 1) {
    /* eslint-disable no-await-in-loop */
    const before = await lastRow();
    reads.length = 0;
    await write(friend);
    while ((await lastRow()) === before) await pause(10);
    const shown = performance.now();
    const read = await eventually(() => reads[0], { timeout: 15_000 }).catch(() => undefined);
    const took = read === undefined ? undefined : Math.round(read - shown);
    console.log(`round ${round}: receipt ${took ?? 'never'} ms after the message showed`);
    if (took === undefined) faults.push(`round ${round}: the open chat was not read`);
    else if (took > AT_ONCE) faults.push(`round ${round}: read only after ${took} ms`);
    await badge
      .waitFor({ state: 'detached', timeout: 5_000 })
      .catch(() => faults.push(`round ${round}: the open chat stays unread`));
    await pause(round % 2 ? 1500 : 100);
    /* eslint-enable no-await-in-loop */
  }

  // Refused, Mark as Read says so; tried again from there, it reads the room.
  await page.getByTestId('home-tab').click();
  await page.goto(`${base}/#/home/`);
  await rows.first().waitFor({ state: 'detached', ...patience });
  await write(friend);
  await badge.waitFor(patience);
  refuse = true;
  await entry.click({ button: 'right' });
  await page.getByRole('button', { name: 'Mark as Read', exact: true }).click();
  const notice = page
    .getByRole('paragraph')
    .filter({ hasText: 'Could not mark the room as read.' });
  await notice.waitFor(patience);
  assert.equal(await badge.count(), 1, 'a refused read leaves the room unread');
  refuse = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await notice.waitFor({ state: 'detached', ...patience });
  await page.mouse.move(4, 4);
  await badge.waitFor({ state: 'detached', ...patience });
  assert.deepEqual(faults, []);
  console.log('PASS an open direct chat is read at once, and a refused Mark as Read says so');
} finally {
  if (faults.length) console.log(faults.join('\n'));
  proxy.close();
  await browser.close();
}
