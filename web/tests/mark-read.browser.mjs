// The space menu closes while the homeserver is still waiting for its writes.
// The batch writes the unread rooms alone, shares its retry-after, and retries
// just a refused room from the notice after navigation.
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
const me = await device(homeserver, account);
const friend = await device(homeserver, peer);
const space = await me.createRoom({
  name: 'Boardwalk',
  preset: 'public_chat',
  creation_content: { type: 'm.space' },
});
const createRoom = async (index) => {
  const room = await friend.createRoom({ name: `Boardwalk ${index}`, preset: 'public_chat' });
  await me.join(room);
  await me.setState(space, 'm.space.child', room, { via: [me.server], order: String(index) });
  const first = await friend.send(room, 'Already read');
  await me.post(`/rooms/${encodeURIComponent(room)}/read_markers`, {
    'm.fully_read': first,
    'm.read': first,
  });
  const latest =
    index === 0
      ? first
      : await friend.sendEvent(room, 'm.room.message', {
          msgtype: 'm.text',
          body: 'Unread mention',
          'm.mentions': { user_ids: [me.userId] },
        });
  return { room, latest };
};
const rooms = [];
for (let index = 0; index < 6; index += 1) {
  // Continuwuity can refuse concurrent room creation for one account.
  // eslint-disable-next-line no-await-in-loop
  rooms.push(await createRoom(index));
}
const marker = (id) =>
  me
    .get(
      `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
        id
      )}/account_data/m.fully_read`
    )
    .then(({ event_id: eventId }) => eventId);

const latestOf = (id) => rooms.find(({ room }) => room === id).latest;

const writes = [];
const gates = new Map(
  rooms.slice(1).map(({ room }) => {
    /** @type {(decision: string) => void} */
    let release = () => {};
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    return [room, { promise, release }];
  })
);
const waiting = new Map(gates);
let limitedAt = 0;
let refused;
const proxy = await matrixProxy(homeserver, async (method, url, headers) => {
  const match = /\/rooms\/([^/]+)\/read_markers$/.exec(url.pathname);
  if (method !== 'POST' || !match || headers['content-length'] === '2') return undefined;
  const room = decodeURIComponent(match[1]);
  writes.push({ room, at: performance.now() });
  const gate = waiting.get(room);
  if (gate) {
    waiting.delete(room);
    if ((await gate.promise) === 'limit') {
      limitedAt = performance.now();
      return { status: 429, body: { errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 } };
    }
  }
  return room === refused
    ? { status: 403, body: { errcode: 'M_FORBIDDEN', error: 'Test refusal' } }
    : undefined;
});

try {
  const page = await browser.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const spaceTab = page.locator(`[data-id="${space}"]`);
  const badge = spaceTab.getByTestId('unread-badge');
  await eventually(async () => (await badge.getAttribute('data-count')) === '5', patience);
  await spaceTab.click({ button: 'right' });
  const item = page.getByRole('button', { name: 'Mark as Read', exact: true });
  await item.click();
  await item.waitFor({ state: 'detached', ...patience });
  await eventually(() => writes.length === 4, patience);
  // Read here as the user asks: the homeserver has answered none of them.
  await badge.waitFor({ state: 'detached', timeout: 2_000 });
  assert.ok(writes.every(({ room }) => room !== rooms[0].room));

  const [limited, rejected] = writes.map(({ room }) => room);
  refused = rejected;
  const fifth = rooms
    .slice(1)
    .find(({ room }) => !writes.some((write) => write.room === room)).room;
  // The pending proxy handlers own the initial gates, even after removing
  // them from the map used for a retry.
  await page.getByTestId('home-tab').click();
  gates.get(limited).release('limit');
  await eventually(() => limitedAt > 0, patience);
  await page.waitForTimeout(100);
  gates.forEach((gate, room) => {
    if (room !== limited) gate.release('forward');
  });
  const fifthWrite = await eventually(() => writes.find(({ room }) => room === fifth), patience);
  assert.ok(fifthWrite.at - limitedAt >= 900, 'the fifth room waited through retry-after');

  const message = 'Could not mark 1 of 6 rooms as read.';
  const notice = page.getByRole('paragraph').filter({ hasText: message });
  await notice.waitFor(patience);
  assert.equal(await notice.count(), 1);
  assert.equal(await page.getByRole('status').filter({ hasText: message }).count(), 1);
  // The refused one alone is unread again.
  await eventually(async () => (await badge.getAttribute('data-count')) === '1', patience);
  // The homeserver has the read room as read already: it is asked nothing.
  assert.deepEqual(
    new Set(writes.map(({ room }) => room)),
    new Set(rooms.slice(1).map(({ room }) => room))
  );
  assert.equal(writes.filter(({ room }) => room === limited).length, 2);

  const firstRetry = writes.length;
  const failedRoom = refused;
  refused = undefined;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await badge.waitFor({ state: 'detached', ...patience });
  await eventually(() => writes.length > firstRetry, patience);
  await eventually(async () => (await marker(failedRoom)) === latestOf(failedRoom), patience);
  assert.deepEqual(
    writes.slice(firstRetry).map(({ room }) => room),
    [failedRoom]
  );
  assert.deepEqual(
    await Promise.all(rooms.map(({ room }) => marker(room))),
    rooms.map(({ latest }) => latest)
  );
  console.log(
    'PASS menu close, unread rooms first, a marker for each of them alone, shared retry-after, and refusal Retry'
  );
} finally {
  gates.forEach((gate) => gate.release('forward'));
  proxy.close();
  await browser.close();
}
