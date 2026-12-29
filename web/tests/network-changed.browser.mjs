// A message sent just as the network changes, as from Wi-Fi to mobile data:
// everything the page asks is cut with the message on its way, before the
// homeserver has it, through a proxy that does so on demand
// (`support/faultProxy.mjs`). One account.
//
// - cut once, twice or three times in a row, each time as the message goes
//   out again: it goes again soon after the network is back, not after the
//   pause for a homeserver that stays away, and is there once;
// - the network gone for five seconds: the same;
// - a proxy whose homeserver is down, whose answers a page cannot read, so
//   that they look like a lost connection, for all the page asks or for its
//   messages alone: the message is not tried over and over, and goes out once
//   the homeserver is back.
//
// What was measured is printed. `BUILT=1` for times that mean something.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, say } from './support/homeserver.mjs';
import { faultProxy } from './support/faultProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and a DIRAC_TEST_ACCOUNTS entry are not set');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const ROOM = 'Breakwater';
const SEND = '/send/m\\.room\\.message/';
/** What a change of the network takes to be over, for all the page asks. */
const CHANGE_MS = 60;
/** The shortest pause for a homeserver that stays away is 5 s, the next 10 s. */
const SOON_MS = 4_000;
/**
 * The tries in 25 s of a homeserver that is down: at once, after 2 s (whether
 * the room is encrypted is asked again soon), 5 s and 10 s more, and once more
 * where the sync's long poll, answered before it went down, ends meanwhile.
 */
const DOWN_MS = 25_000;
const TRIES_WHILE_DOWN = 5;
/**
 * Of one that answers all but messages: at once, after 5 s and 10 s more, and
 * where syncs are answered often, three soon after an answer and one more once
 * 15 s have passed.
 */
const TRIES_REFUSED = 3 + 3 + 1;

const proxy = await faultProxy(homeserver);
const me = await device(homeserver, accounts[0]);
const room = await me.createRoom({ name: ROOM, preset: 'private_chat' });
await me.send(room, 'before the weather');

const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');

const isSend = (entry) => entry.method === 'PUT' && new RegExp(SEND).test(entry.path);
/**
 * What is asked before each try of a message in a room that is not encrypted,
 * without the browser's own question whether it may ask (`OPTIONS`).
 */
const isAskedFirst = (entry) =>
  entry.method === 'GET' && /\/state\/m\.room\.encryption\/?$/.test(entry.path);
const sendsFrom = (from) => proxy.log.slice(from).filter(isSend);
const wentOut = (from) => sendsFrom(from).find((entry) => entry.status === 200);

/**
 * The event is on the homeserver once. Synapse lists it only some tenths of a
 * second after it answered the one who sent it, when it is busy; and one sent
 * twice would be listed by a moment later.
 */
const thereOnce = async (body) => {
  const times = async () => {
    const { chunk } = await me.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=30`);
    return chunk.filter((event) => event.content?.body === body).length;
  };
  await eventually(times, { timeout: 5_000, every: 100 });
  await sleep(1_000);
  assert.equal(await times(), 1, body);
};

/**
 * Sends `body`, and takes the network away with each of its first `cuts`
 * tries, for `awayMs`. How long after each return it was tried again. What
 * the browser asks again by itself meanwhile fails as well.
 */
const sendThrough = async (page, body, cuts, awayMs = CHANGE_MS) => {
  let seen = proxy.log.length;
  const cutAt = [];
  const backAt = [];
  proxy.faults = { resetShare: 1, paths: SEND };
  const cutting = (async () => {
    while (cutAt.length < cuts) {
      if (sendsFrom(seen).some((entry) => entry.fault === 'reset')) {
        proxy.faults = { resetShare: 1 };
        proxy.drop();
        cutAt.push(Date.now());
        await sleep(awayMs);
        proxy.drop();
        backAt.push(Date.now());
        seen = proxy.log.length;
        proxy.faults = cutAt.length < cuts ? { resetShare: 1, paths: SEND } : {};
      }
      await sleep(1);
    }
  })();
  await say(page, body);
  await cutting;
  await eventually(() => wentOut(seen), { timeout: 90_000, every: 20 });
  const arrived = Date.parse(wentOut(seen).at);
  const waits = backAt.map((at, k) => (cutAt[k + 1] ?? arrived) - at);
  console.log(`${body}: tried again ${waits.join(', ')} ms after the network was back`);
  await thereOnce(body);
  // Taken in before the next one is sent.
  await sleep(1_500);
  return waits;
};

const run = async (page) => {
  await page.context().route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [proxy.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  await goOnUnverified(page);
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
  await page.getByText(ROOM, { exact: true }).first().click(PATIENCE);
  await page.getByText('before the weather').waitFor(PATIENCE);
  await sleep(4_000);

  /** @type {[string, number, number?][]} */
  const changes = [
    ['cut once', 1],
    ['cut twice', 2],
    ['cut three times', 3],
    ['gone for five seconds', 1, 5_000],
  ];
  for (const [name, cuts, awayMs] of changes) {
    const waits = await sendThrough(page, name, cuts, awayMs);
    waits.forEach((wait) => assert.ok(wait < SOON_MS, `${name}: ${waits.join(', ')} ms`));
  }

  /** @type {[string, string | undefined, number][]} */
  const outages = [
    ['while it is down', undefined, TRIES_WHILE_DOWN],
    ['while messages fail', SEND, TRIES_REFUSED],
  ];
  for (const [name, paths, most] of outages) {
    const from = proxy.log.length;
    proxy.faults = { badGatewayShare: 1, paths };
    await say(page, name);
    await sleep(DOWN_MS);
    const tries = proxy.log.slice(from).filter(isAskedFirst).length;
    proxy.faults = {};
    console.log(`${name}: ${tries} tries in ${DOWN_MS / 1000} s, ${sendsFrom(from).length} sent`);
    assert.ok(tries >= 1 && tries <= most, `${name}: ${tries} tries`);
    await eventually(() => wentOut(from), { timeout: 90_000 });
    await thereOnce(name);
    await sleep(1_500);
  }
};

try {
  const context = await browser.newContext();
  await run(await context.newPage());
  console.log('ok');
} finally {
  await browser.close();
  proxy.close();
}
