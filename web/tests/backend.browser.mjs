// Drives the real backend (WebAssembly in shared workers) against a real
// homeserver, from two tabs of one browser. Unlike the other suites this one
// needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { readFileSync } from 'node:fs';

// The version the app's own code greets the backend with, read from the
// generated protocol, so a version bump does not strand this suite.
const PROTOCOL_VERSION = Number(
  /export const PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync(new URL('../src/backend/protocol.gen.ts', import.meta.url), 'utf8')
  )[1]
);

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

// A bundled engine by name, or an installed browser by channel.
const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = 60_000;

/** Opens a tab on the harness page. */
const openTab = async (context, errors) => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(`${base}/tests/backend.html`);
  await page.waitForFunction(() => window.backendHarness !== undefined);
  return page;
};

const request = (page, method, params, account) =>
  page.evaluate(([m, p, a]) => window.backendHarness.request(m, p, a), [method, params, account]);

const open = (page, stream, params, account) =>
  page.evaluate(([s, p, a]) => window.backendHarness.open(s, p, a), [stream, params, account]);

/**
 * Waits until the stream's state satisfies `check`, and returns the state.
 * `check` runs in the page, so it can use nothing from this file.
 */
const until = async (page, handle, what, check) => {
  try {
    const result = await page.waitForFunction(
      ([h, source]) => {
        const state = window.backendHarness.read(h);
        // eslint-disable-next-line no-new-func
        return state && new Function('state', `return (${source})(state)`)(state) ? state : false;
      },
      [handle, check.toString()],
      { timeout: PATIENCE }
    );
    return await result.jsonValue();
  } catch (error) {
    const state = await page.evaluate((h) => window.backendHarness.read(h), handle);
    throw new Error(
      `timed out waiting for ${what}; state: ${JSON.stringify(state).slice(0, 2000)}`
    );
  }
};

const login = async (page, account) => {
  const { account: pending } = await request(page, 'accounts.beginLogin', {});
  const info = await request(page, 'auth.discover', { server: homeserver }, pending);
  assert.equal(info.slidingSync, true);
  // A refused login leaves the pending account usable.
  const refused = await request(
    page,
    'auth.loginPassword',
    { server: homeserver, user: account.user, password: 'not the password' },
    pending
  ).then(
    () => undefined,
    (error) => error.message
  );
  // Each homeserver words the refusal its own way; all of them name the
  // password.
  assert.match(refused ?? '', /password/i);
  const loggedIn = await request(
    page,
    'auth.loginPassword',
    { server: homeserver, user: account.user, password: account.password },
    pending
  );
  return loggedIn.account;
};

const messages = (state) =>
  state.items
    .filter((item) => item.kind === 'event' && item.body.t === 'message')
    .map((item) => item.body.content.body);

const send = (page, roomId, body, account) =>
  request(
    page,
    'timeline.send',
    { roomId, focus: { t: 'live' }, content: { msgtype: 'm.text', body } },
    account
  );

try {
  const context = await browser.newContext();
  const errors = [];
  const started = Date.now();

  // First tab: both accounts log in.
  const first = await openTab(context, errors);
  const sharedWorkers = await first.evaluate(() => window.backendHarness.sharedWorkers);
  const hello = await request(first, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
  assert.equal(hello.host, 'web');
  const accountsSub = await open(first, 'accounts', {});
  await until(first, accountsSub, 'the account list', (s) => s.status === 'ready');
  const helloMs = Date.now() - started;

  const alice = await login(first, accounts[0]);
  const bob = await login(first, accounts[1]);
  await until(
    first,
    accountsSub,
    'both accounts syncing',
    (s) => s.items.length === 2 && s.items.every((a) => a.phase === 'ready' && a.sync === 'running')
  );

  const aliceRooms = await open(first, 'rooms', {}, alice);
  const { roomId } = await request(
    first,
    'room.create',
    { request: { name: 'Shared workers', invite: [bob] } },
    alice
  );
  await until(first, aliceRooms, 'the new room', (s) =>
    s.items.some((r) => r.name === 'Shared workers' && r.membership === 'joined')
  );
  await request(first, 'room.join', { idOrAlias: roomId, via: [] }, bob);

  const timelineParams = { roomId, focus: { t: 'live' }, showHidden: false };
  const aliceTimeline = await open(first, 'timeline', timelineParams, alice);
  await send(first, roomId, 'from the first tab', alice);
  await until(first, aliceTimeline, 'the message to be sent', (s) =>
    s.items.some(
      (i) => i.kind === 'event' && i.eventId && i.body.content?.body === 'from the first tab'
    )
  );

  // Second tab: no login, the same workers. It shows the other account.
  const second = await openTab(context, errors);
  const secondAccounts = await open(second, 'accounts', {});
  const seen = await until(
    second,
    secondAccounts,
    'the second tab to see both accounts',
    (s) => s.status === 'ready' && s.items.length === 2 && s.items.every((a) => a.phase === 'ready')
  );
  assert.deepEqual(seen.items.map((a) => a.account).sort(), [alice, bob].sort());

  const bobTimeline = await open(second, 'timeline', timelineParams, bob);
  const bobSaw = await until(second, bobTimeline, 'the first message in the second tab', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'from the first tab')
  );
  assert.ok(messages(bobSaw).includes('from the first tab'));

  // A message from the second tab reaches the first without any reload.
  await send(second, roomId, 'from the second tab', bob);
  await until(first, aliceTimeline, 'the second message in the first tab', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'from the second tab')
  );

  // The first tab closes; the workers and the second tab carry on.
  await first.close();
  await send(second, roomId, 'after the first tab closed', bob);
  await until(second, bobTimeline, 'a message after the first tab closed', (s) =>
    s.items.some(
      (i) =>
        i.kind === 'event' && i.eventId && i.body.content?.body === 'after the first tab closed'
    )
  );

  // A reload restores both sessions from storage.
  await second.reload();
  await second.waitForFunction(() => window.backendHarness !== undefined);
  const reloaded = await open(second, 'accounts', {});
  await until(
    second,
    reloaded,
    'both accounts after a reload',
    (s) => s.status === 'ready' && s.items.length === 2 && s.items.every((a) => a.phase === 'ready')
  );
  const aliceAgain = await open(second, 'timeline', timelineParams, alice);
  const history = await until(second, aliceAgain, 'the history after a reload', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'after the first tab closed')
  );
  assert.deepEqual(messages(history), [
    'from the first tab',
    'from the second tab',
    'after the first tab closed',
  ]);

  // Removing an account takes it out of every tab's list.
  await request(second, 'accounts.remove', { account: bob });
  await until(second, reloaded, 'one account left', (s) => s.items.length === 1);

  const fatal = await second.evaluate(() => window.backendHarness.fatal);
  assert.deepEqual(fatal, []);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      sharedWorkers,
      helloMs,
      twoTabs: true,
      reload: true,
      remove: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
