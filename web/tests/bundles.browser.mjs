// Two builds of the app in one browser: tabs loaded before and after a
// deployment. The backend's workers take a lock named after what they run,
// so only one of each runs across builds; an older one yields to a newer
// one and its tabs are told to reload, and a newer one that an older one
// does not yield to says so. Needs no homeserver.
//
// A newer build is played by posting its version where workers announce
// theirs, and an older one that does not yield by holding a worker's lock
// from the page.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { readFileSync } from 'node:fs';

const PROTOCOL_VERSION = Number(
  /export const PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync(new URL('../src/backend/protocol.gen.ts', import.meta.url), 'utf8')
  )[1]
);

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const openTab = async (context, errors) => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/backend.html`);
  await page.waitForFunction(() => window.backendHarness !== undefined);
  return page;
};

const request = (page, method, params, account) =>
  page.evaluate(([m, p, a]) => window.backendHarness.request(m, p, a), [method, params, account]);

/** The worker locks held in this browser profile, by name. */
const heldLocks = (page) =>
  page.evaluate(async () =>
    (await navigator.locks.query()).held
      .map((lock) => lock.name)
      .filter((n) => n.startsWith('dirac-worker:'))
  );

/** Waits until `check` holds for the worker locks held. */
const untilLocks = async (page, what, check, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const held = await heldLocks(page);
    if (check(held)) return held;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${held}`);
    await page.waitForTimeout(100);
  }
};

/** What a build far in the future announces. */
const announceNewer = (page, worker) =>
  page.evaluate((name) => {
    const channel = new BroadcastChannel(`dirac-worker-version:${name}`);
    channel.postMessage({ build: Number.MAX_SAFE_INTEGER });
    channel.close();
  }, worker);

try {
  const errors = [];

  // A newer build arrives: this build's workers stop, what the tab waits
  // for is settled at once, and the tab is told it was updated.
  {
    const context = await browser.newContext();
    const tab = await openTab(context, errors);
    await request(tab, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
    const { account: pending } = await request(tab, 'accounts.beginLogin', {});
    const slot = pending.slice('pending:'.length);
    const worker = `dirac-account-${slot}`;
    // A lookup that would take a long time: nothing answers at this address.
    const lookup = tab.evaluate(
      (account) =>
        window.backendHarness
          .request('auth.discover', { server: 'http://10.255.255.1:9' }, account)
          .then(
            () => 'answered',
            (error) => error.message
          ),
      pending
    );
    // Awaited below; a failure before then is the one to report.
    lookup.catch(() => undefined);
    await untilLocks(tab, "the account worker's lock", (held) =>
      held.includes(`dirac-worker:${worker}`)
    );
    assert.deepEqual(
      (await heldLocks(tab)).sort(),
      [`dirac-worker:${worker}`, 'dirac-worker:dirac-hub'].sort()
    );

    const announced = Date.now();
    await announceNewer(tab, worker);
    const settled = await lookup;
    const settleMs = Date.now() - announced;
    assert.match(settled, /updated in another tab/);
    assert.ok(settleMs < 3_000, `the lookup was settled after ${settleMs} ms`);
    await tab.waitForFunction(() => window.backendHarness.versions.updated, null, {
      timeout: 5_000,
    });
    // The worker let go of its stores and its lock, for the newer build.
    await untilLocks(
      tab,
      'the stopped worker to let go of its lock',
      (held) => !held.includes(`dirac-worker:${worker}`),
      10_000
    );
    // Nothing reaches a stopped worker any more.
    const after = await request(tab, 'auth.discover', { server: 'example.org' }, pending).then(
      () => 'answered',
      (error) => error.message
    );
    assert.match(after, /updated in another tab/);
    await context.close();
  }

  // An older build keeps the hub and does not yield: the tab hears that it
  // is blocked, and the hub starts once the other lets go.
  {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      if (window.location.pathname !== '/tests/backend.html') return;
      navigator.locks.request(
        'dirac-worker:dirac-hub',
        () =>
          new Promise((resolve) => {
            window.releaseOlderHub = resolve;
          })
      );
    });
    const tab = await openTab(context, errors);
    const hello = tab.evaluate(
      (version) => window.backendHarness.request('app.hello', { protocolVersion: version }),
      PROTOCOL_VERSION
    );
    await tab.waitForFunction(() => window.backendHarness.versions.blocked, null, {
      timeout: 20_000,
    });
    await tab.evaluate(() => window.releaseOlderHub());
    const greeted = await hello;
    assert.equal(greeted.host, 'web');
    await context.close();
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browserName, updated: true, blocked: true }));
} finally {
  await browser.close();
}
