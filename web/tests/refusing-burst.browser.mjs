// A homeserver that refuses everything for ten seconds, as the proxy in front
// of a far, busy one does (503), in the real app through the proxy of
// `support/faultProxy.mjs`: one request at a time finds out whether it still
// does, everything else waits for that, and the app is back soon after the
// homeserver is, with what was written meanwhile there once. The refusal comes
// in three ways: one a browser does not let the page read, as it looks like a
// lost connection; one it does; and one that says how long to wait.
//
// Two accounts. What was measured is printed (`BURST`).

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, say } from './support/homeserver.mjs';
import { faultProxy } from './support/faultProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const ROOM = 'Breakwater';
const REFUSES_MS = 10_000;
/** Two to learn that it refuses, the browser's own questions, then one every two seconds. */
const REQUESTS = 11;
/** Asked again within two seconds and a little, or once what it asked for is over. */
const ASKED_AFTER_MS = 2_500;
/** The random time added to what it asked for, and the way there. */
const SPREAD_MS = 1_200;
const WHOLE_AFTER_MS = 6_000;

const proxy = await faultProxy(homeserver);
const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const room = await me.createRoom({ name: ROOM, preset: 'private_chat', invite: [friend.userId] });
await friend.join(room);
await friend.send(room, 'before the weather');

const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');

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

  /** @type {[string, object][]} */
  const ways = [
    ['unreadable', { turnedAwayShare: 1 }],
    ['unreadable again', { turnedAwayShare: 1 }],
    ['readable', { unavailableShare: 1 }],
    ['asks for 3 s', { unavailableShare: 1, retryAfter: 3 }],
  ];
  const measured = [];
  for (const [name, faults] of ways) {
    const from = proxy.log.length;
    const refused = Date.now();
    proxy.faults = faults;
    // The long poll that waits is answered, and the next is refused.
    await friend.send(room, `${name}, first`);
    await sleep(2_000);
    await say(page, `${name}, going`);
    await sleep(2_000);
    await friend.send(room, `${name}, coming`);
    await sleep(Math.max(0, refused + REFUSES_MS - Date.now()));
    proxy.faults = {};
    const back = Date.now();
    const refusedOnes = proxy.log.slice(from).filter((entry) => entry.status === 503);
    const at = (entry) => Date.parse(entry.at);
    const first = () => proxy.log.slice(from).find((entry) => at(entry) >= back);
    const out = () =>
      proxy.log
        .slice(from)
        .find(
          (entry) => entry.method === 'PUT' && entry.status === 200 && /\/send\//.test(entry.path)
        );
    const [shownAfter, outAfter] = await Promise.all([
      page
        .getByText(`${name}, coming`, { exact: true })
        .waitFor(PATIENCE)
        .then(() => Date.now() - back),
      eventually(out, { timeout: 60_000, every: 20 }).then(() => at(out()) + out().ms - back),
    ]);
    const askedAfter = at(first()) - back;
    console.log(
      `BURST ${name}: ${refusedOnes.length} requests in ${REFUSES_MS / 1000} s, asked again ` +
        `after ${askedAfter} ms, what came is shown after ${shownAfter} ms, what was written ` +
        `is out after ${outAfter} ms`
    );
    refusedOnes.forEach((entry) =>
      console.log(`BURST   ${at(entry) - refused} ${entry.method} ${entry.path.slice(0, 70)}`)
    );
    const within = faults.retryAfter ? faults.retryAfter * 1_000 + SPREAD_MS : ASKED_AFTER_MS;
    measured.push({ name, requests: refusedOnes.length, askedAfter, within, shownAfter, outAfter });
    await sleep(6_000);
    // Read only now: Synapse lists an event some tenths of a second late.
    const { chunk } = await me.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=30`);
    const times = chunk.filter((event) => event.content?.body === `${name}, going`).length;
    assert.equal(times, 1, `${name}: what was written is there ${times} times`);
  }
  measured.forEach(({ name, requests, askedAfter, within, shownAfter, outAfter }) => {
    assert.ok(requests <= REQUESTS, `${name}: ${requests} requests`);
    assert.ok(askedAfter < within, `${name}: asked again after ${askedAfter} ms`);
    assert.ok(shownAfter < WHOLE_AFTER_MS, `${name}: shown after ${shownAfter} ms`);
    assert.ok(outAfter < WHOLE_AFTER_MS, `${name}: out after ${outAfter} ms`);
  });
};

try {
  const context = await browser.newContext();
  await run(await context.newPage());
  console.log('ok');
} finally {
  await browser.close();
  proxy.close();
}
