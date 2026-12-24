// Two builds of the app in one browser: tabs loaded before and after a
// deployment. The backend's workers take a lock named after what they run,
// so only one of each runs across builds; an older one yields to a newer
// one and its tabs move over to it (or are told to reload where they
// cannot), and a newer one that an older one does not yield to says so.
// Needs no homeserver.
//
// A newer build is played by posting its version where workers announce
// theirs, and an older one that does not yield by holding a worker's lock
// from the page. The handovers after that run two real builds of this
// checkout side by side on one origin, under /a/ (the older) and /b/ (the
// newer): two Vite servers in this process behind one front server. The
// handover during a logout needs a homeserver, which it reaches through a
// proxy here that can hold a request back.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { ownHosts } from './support/ownHosts.mjs';

const PROTOCOL_VERSION = Number(
  /export const PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync(new URL('../src/backend/protocol.gen.ts', import.meta.url), 'utf8')
  )[1]
);

// No one is there, and nothing says so: a request to it stays open.
ownHosts.push('10.255.255.1');
const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const port = Number(new URL(base).port);
/** Where the two builds are served, and the homeserver proxy listens. */
const frontPort = Number(process.env.BUNDLES_PORT ?? port + 1);
const proxyPort = Number(process.env.BUNDLES_PROXY_PORT ?? port + 2);
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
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

const listen = (server, at) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(at, '127.0.0.1', resolve);
  });

/**
 * Two builds of this checkout on one origin: /a/ made first, so older, and
 * /b/. `failWasm.b` makes the newer one's WebAssembly fail to load.
 */
const twoBuilds = async () => {
  const { createServer } = await import('vite');
  const make = async (name) => {
    const server = await createServer({
      base: `/${name}/`,
      appType: 'mpa',
      cacheDir: `/tmp/dirac-bundles-vite-${name}`,
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false, ws: false },
    });
    // The build's time is read when its configuration loads.
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    return server;
  };
  const builds = { a: await make('a'), b: await make('b') };
  const failWasm = { a: false, b: false };
  const front = http.createServer((req, res) => {
    const name = /^\/(a|b)\//.exec(req.url ?? '')?.[1];
    if (!name) {
      res.writeHead(404).end();
      return;
    }
    if (failWasm[name] && /\.wasm(\?|$)/.test(req.url)) {
      res.writeHead(503).end('unavailable');
      return;
    }
    builds[name].middlewares(req, res, () => res.writeHead(404).end());
  });
  await listen(front, frontPort);
  return {
    url: (name) => `http://127.0.0.1:${frontPort}/${name}/tests/backend.html`,
    failWasm,
    close: async () => {
      front.close();
      await Promise.all([builds.a.close(), builds.b.close()]);
    },
  };
};

/**
 * The homeserver behind a proxy that can hold the next logout back. It
 * keeps discovery on itself: no well-known answers, and none in a login's
 * answer.
 */
const holdingProxy = async () => {
  const target = new URL(homeserver);
  const state = {
    holdNextLogout: false,
    held: false,
    answered: false,
    release: () => {},
    /**
     * Requests to hold, each the first that `match` takes, until its
     * `release`: `{ match(req, body), taken, release }`.
     */
    holds: [],
  };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/.well-known/')) {
      res.writeHead(404, { 'access-control-allow-origin': '*' }).end();
      return;
    }
    const forward = (body, held = false) => {
      const upstream = http.request(
        {
          host: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: target.host },
        },
        (answer) => {
          const chunks = [];
          answer.on('data', (c) => chunks.push(c));
          answer.on('end', () => {
            let data = Buffer.concat(chunks);
            if (req.method === 'POST' && /\/login$/.test(req.url) && answer.statusCode === 200) {
              const json = JSON.parse(data.toString());
              delete json.well_known;
              data = Buffer.from(JSON.stringify(json));
            }
            const headers = { ...answer.headers, 'content-length': data.length };
            delete headers['transfer-encoding'];
            res.writeHead(answer.statusCode, headers).end(data);
            if (held) state.answered = true;
          });
        }
      );
      upstream.on('error', () => res.writeHead(502).end());
      upstream.end(body);
    };
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const hold = state.holds.find((each) => !each.taken && each.match(req, body.toString()));
      if (hold) {
        hold.taken = true;
        res.on('error', () => undefined);
        hold.release = () => forward(body);
        return;
      }
      if (req.method === 'POST' && /\/logout$/.test(req.url) && state.holdNextLogout) {
        // Held until the test lets it go, or for two minutes at most.
        state.holdNextLogout = false;
        state.held = true;
        let released = false;
        state.release = () => {
          if (released) return;
          released = true;
          forward(body, true);
        };
        setTimeout(state.release, 120_000);
        return;
      }
      forward(body);
    });
  });
  await listen(server, proxyPort);
  return { url: `http://127.0.0.1:${proxyPort}`, state, close: () => server.close() };
};

/** Polls `check` from here until it holds. */
const until = async (what, check, timeout = 60_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
};

/** The accounts a tab's backend lists. */
const listed = (page) =>
  page.evaluate(async () => {
    if (window.accountsHandle === undefined) {
      window.accountsHandle = window.backendHarness.open('accounts', {});
    }
    const read = window.backendHarness.read(window.accountsHandle);
    return read && 'items' in read ? read.items : [];
  });

/** A value the backend keeps in the browser, by key. */
const storedValue = (page, key) =>
  page.evaluate(
    (k) =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open('dirac-app');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const database = opening.result;
          const getting = database.transaction('values').objectStore('values').get(k);
          getting.onsuccess = () => {
            database.close();
            resolve(getting.result ?? null);
          };
          getting.onerror = () => reject(getting.error);
        };
      }),
    key
  );

/** How many of an account's stores exist. */
const storesOf = (page, slot) =>
  page.evaluate(
    async (prefix) => (await indexedDB.databases()).filter((d) => d.name.startsWith(prefix)).length,
    `dirac-${slot}:`
  );

/** What a build far in the future announces. */
const announceNewer = (page, worker) =>
  page.evaluate(
    ([name, protocol]) => {
      const channel = new BroadcastChannel(`dirac-worker-version:${name}`);
      // The same protocol, and no script to move to: the tab is told so.
      channel.postMessage({ build: Number.MAX_SAFE_INTEGER, protocol });
      channel.close();
    },
    [worker, PROTOCOL_VERSION]
  );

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
    // A lookup that would take a long time: nothing answers at this address,
    // on a port the browser does not refuse at once (it refuses 9).
    const lookup = tab.evaluate(
      (account) =>
        window.backendHarness
          .request('auth.discover', { server: 'http://10.255.255.1:8448' }, account)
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

  // The app's backend breaks (a panic in the hub) while a second tab keeps
  // it open: Retry in the first tab reaches a working backend, not the
  // broken worker the other tab still holds.
  const retried = {};
  {
    const context = await browser.newContext();
    const first = await openTab(context, errors);
    const second = await openTab(context, errors);
    assert.equal((await first.evaluate(() => window.backendHarness.startApp())).host, 'web');
    assert.equal((await second.evaluate(() => window.backendHarness.startApp())).host, 'web');
    await first.evaluate(() => window.backendHarness.breakApp());
    await first.waitForFunction(() => window.backendHarness.appLost.length > 0, null, {
      timeout: 10_000,
    });
    const again = await first.evaluate(() => window.backendHarness.startApp());
    assert.equal(again.host, 'web', `Retry with a second tab open: ${JSON.stringify(again)}`);
    retried.shared = true;
    await context.close();
  }

  // The same where this browser has no shared workers, so each tab runs its
  // own: Retry in the same tab is not taken for another tab.
  {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      delete window.SharedWorker;
    });
    const tab = await openTab(context, errors);
    assert.equal(await tab.evaluate(() => window.backendHarness.sharedWorkers), false);
    assert.equal((await tab.evaluate(() => window.backendHarness.startApp())).host, 'web');
    await tab.evaluate(() => window.backendHarness.breakApp());
    await tab.waitForFunction(() => window.backendHarness.appLost.length > 0, null, {
      timeout: 10_000,
    });
    const again = await tab.evaluate(() => window.backendHarness.startApp());
    assert.equal(again.host, 'web', `Retry without shared workers: ${JSON.stringify(again)}`);
    retried.dedicated = true;
    await context.close();
  }

  // The two builds' pages run without Vite's live reload, whose client
  // complains that it has no connection.
  const buildError = (error) => {
    if (!/^WebSocket closed without opened/.test(error.message)) errors.push(error.message);
  };
  const builds = await twoBuilds();
  const outcome = { browser: browserName, updated: true, blocked: true, retried };
  try {
    // A newer build that cannot load its WebAssembly says nothing: the
    // older one keeps running, and its tabs are not told to reload.
    {
      const context = await browser.newContext();
      const older = await context.newPage();
      older.on('pageerror', buildError);
      await older.goto(builds.url('a'));
      await older.waitForFunction(() => window.backendHarness !== undefined);
      await request(older, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
      builds.failWasm.b = true;
      const broken = await context.newPage();
      broken.on('pageerror', buildError);
      await broken.goto(builds.url('b'));
      await broken.waitForFunction(() => window.backendHarness !== undefined);
      const refused = await request(broken, 'app.hello', {
        protocolVersion: PROTOCOL_VERSION,
      }).then(
        () => 'answered',
        (error) => error.message
      );
      assert.notEqual(refused, 'answered');
      await older.waitForTimeout(2_000);
      assert.equal(await older.evaluate(() => window.backendHarness.versions.updated), false);
      const state = await request(older, 'app.state', {});
      assert.ok(state, 'the older build still answers');
      assert.ok((await heldLocks(older)).includes('dirac-worker:dirac-hub'));
      builds.failWasm.b = false;
      await context.close();
      outcome.brokenReplacement = true;
    }

    // A newer build opens while the older one's tab is in a call: the older
    // one keeps running, the newer tab says that it waits for the call, and
    // it starts once the call ends, with nothing to reload.
    {
      const context = await browser.newContext();
      try {
        const older = await context.newPage();
        older.on('pageerror', buildError);
        await older.goto(builds.url('a'));
        await older.waitForFunction(() => window.backendHarness !== undefined);
        assert.equal((await older.evaluate(() => window.backendHarness.startApp())).host, 'web');
        await older.evaluate(() => window.backendHarness.holdApp(true));
        const newer = await context.newPage();
        newer.on('pageerror', buildError);
        await newer.goto(builds.url('b'));
        await newer.waitForFunction(() => window.backendHarness !== undefined);
        await newer.evaluate(() => {
          /** @type {any} */ (window).started = window.backendHarness.startApp();
        });
        // Told at once, not after the wait for an older version that does
        // not yield.
        await newer.waitForFunction(
          () => window.backendHarness.startWaits.includes('callElsewhere'),
          null,
          { timeout: 5_000 }
        );
        await newer.waitForTimeout(2_000);
        assert.deepEqual(await older.evaluate(() => window.backendHarness.appLost), []);
        assert.ok(await request(older, 'app.state', {}), 'the call keeps the older build');
        await older.evaluate(() => window.backendHarness.holdApp(false));
        const started = await newer.evaluate(() => /** @type {any} */ (window).started);
        assert.equal(started.host, 'web', `the newer start: ${JSON.stringify(started)}`);
        // The older tab goes on, on the newer build's workers.
        await newer.waitForTimeout(2_000);
        assert.deepEqual(await older.evaluate(() => window.backendHarness.appLost), []);
        assert.ok(await request(older, 'app.state', {}), 'the older tab goes on');
        outcome.handoverAfterCall = true;
      } finally {
        await context.close();
      }
    }

    // A newer build takes over while the older one is logging out on a
    // homeserver that takes long to answer: the older one lets go after a
    // while, and the logout it had under way, once it is answered, changes
    // nothing the newer one stores, even after the account has signed in
    // again there.
    if (homeserver && accounts.length > 0) {
      const proxy = await holdingProxy();
      const context = await browser.newContext();
      try {
        const older = await context.newPage();
        older.on('pageerror', buildError);
        await older.goto(builds.url('a'));
        await older.waitForFunction(() => window.backendHarness !== undefined);
        await request(older, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        const { account: pending } = await request(older, 'accounts.beginLogin', {});
        const slot = pending.slice('pending:'.length);
        await request(older, 'auth.discover', { server: proxy.url }, pending);
        const signIn = {
          server: proxy.url,
          user: accounts[0].user,
          password: accounts[0].password,
        };
        const { account } = await request(older, 'auth.loginPassword', signIn, pending);
        await until('the account syncing', async () =>
          (await listed(older)).some((a) => a.account === account && a.phase === 'ready')
        );

        proxy.state.holdNextLogout = true;
        await older.evaluate((a) => {
          window.logout = window.backendHarness.request('auth.logout', {}, a).then(
            () => 'done',
            (error) => error.message
          );
        }, account);
        await until('the logout to reach the homeserver', () => proxy.state.held, 10_000);

        const newer = await context.newPage();
        newer.on('pageerror', buildError);
        await newer.goto(builds.url('b'));
        await newer.waitForFunction(() => window.backendHarness !== undefined);
        await request(newer, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        assert.match(await older.evaluate(() => window.logout), /updated in another tab/);
        // The newer build finishes the logout the older one started.
        await until('the logout finished by the newer build', async () =>
          (await listed(newer)).some((a) => a.slot === slot && a.phase === 'pending')
        );
        await request(newer, 'auth.discover', { server: proxy.url }, pending);
        const again = await request(newer, 'auth.loginPassword', signIn, pending);
        assert.equal(again.account, account);
        await until('the account syncing again', async () =>
          (await listed(newer)).some((a) => a.account === account && a.phase === 'ready')
        );
        assert.equal(proxy.state.answered, false, 'the held logout is still held');

        proxy.state.release();
        await until('the held logout to be answered', () => proxy.state.answered, 30_000);
        await newer.waitForTimeout(5_000);
        assert.ok(await storedValue(newer, `session/${slot}`), 'the new session is still stored');
        assert.ok((await storesOf(newer, slot)) > 0, "the account's stores are still there");
        const after = await listed(newer);
        assert.ok(
          after.some((a) => a.account === account && a.phase === 'ready'),
          JSON.stringify(after)
        );
        await newer.evaluate((a) => window.backendHarness.removeAsUser(a), account);
        outcome.handoverDuringLogout = true;
      } finally {
        await context.close();
        proxy.close();
      }
    }

    // A newer build takes over while the older one's index worker carries
    // requests out and loses its answers: the older one's request to close
    // the index goes unanswered, and it lets go all the same, so that the
    // newer one starts, with the index.
    if (homeserver && accounts.length > 0) {
      const context = await browser.newContext();
      try {
        const older = await context.newPage();
        older.on('pageerror', buildError);
        await older.goto(builds.url('a'));
        await older.waitForFunction(() => window.backendHarness !== undefined);
        await request(older, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        const { account: pending } = await request(older, 'accounts.beginLogin', {});
        const slot = pending.slice('pending:'.length);
        await request(older, 'auth.discover', { server: homeserver }, pending);
        const { account } = await request(
          older,
          'auth.loginPassword',
          { server: homeserver, user: accounts[0].user, password: accounts[0].password },
          pending
        );
        await request(older, 'search.setIndexing', { enabled: true, onlyIfUnset: true }, account);
        await until('the account syncing', async () =>
          (await listed(older)).some((a) => a.account === account && a.phase === 'ready')
        );
        // The index worker runs once it is asked something.
        await request(older, 'search.count', { rooms: [], terms: 'anything' }, account);
        await older.evaluate(
          (s) => globalThis.diracIndexWorkers.get(s).postMessage({ t: 'hold' }),
          slot
        );

        const newer = await context.newPage();
        newer.on('pageerror', buildError);
        await newer.goto(builds.url('b'));
        await newer.waitForFunction(() => window.backendHarness !== undefined);
        const asked = Date.now();
        await request(newer, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        await until(
          'the account running in the newer build',
          async () =>
            (await listed(newer)).some((a) => a.account === account && a.phase === 'ready'),
          60_000
        );
        // The account can take commands while its separate index worker opens.
        const index = await newer.evaluate(
          (a) => window.backendHarness.open('searchIndex', {}, a),
          account
        );
        try {
          await until('the newer build’s search index to open', () =>
            newer.evaluate((handle) => {
              const snapshot = window.backendHarness.read(handle);
              const state =
                /** @type {import('../src/backend/protocol.gen').IndexState | undefined} */ (
                  snapshot && 'value' in snapshot ? snapshot.value : undefined
                );
              return state?.enabled && state.settled && !state.unavailable;
            }, index)
          );
        } finally {
          await newer.evaluate((handle) => window.backendHarness.close(handle), index);
        }
        const count = await request(
          newer,
          'search.count',
          { rooms: [], terms: 'anything' },
          account
        );
        assert.equal(typeof count.count, 'number');
        const takeoverMs = Date.now() - asked;
        await newer.evaluate((a) => window.backendHarness.removeAsUser(a), account);
        outcome.handoverWithIndexStuck = { takeoverMs };
      } finally {
        await context.close();
      }
    }

    // A newer build takes over while the older one's deletion of an
    // account's stores waits on a connection something else holds open.
    // The older one keeps its lock until the deletion settles, however long
    // that is; the newer one's tab is told after a while that an older
    // version holds things up, and the newer worker starts only once the
    // deletion is done.
    if (homeserver && accounts.length > 0) {
      const context = await browser.newContext();
      try {
        const older = await context.newPage();
        older.on('pageerror', buildError);
        await older.goto(builds.url('a'));
        await older.waitForFunction(() => window.backendHarness !== undefined);
        await request(older, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        const { account: pending } = await request(older, 'accounts.beginLogin', {});
        const slot = pending.slice('pending:'.length);
        await request(older, 'auth.discover', { server: homeserver }, pending);
        const { account } = await request(
          older,
          'auth.loginPassword',
          { server: homeserver, user: accounts[0].user, password: accounts[0].password },
          pending
        );
        await until('the account syncing', async () =>
          (await listed(older)).some((a) => a.account === account && a.phase === 'ready')
        );
        await older.evaluate(async (prefix) => {
          const { name } = (await indexedDB.databases()).find((d) => d.name.startsWith(prefix));
          window.heldStore = await new Promise((resolve, reject) => {
            const opening = indexedDB.open(name);
            opening.onerror = () => reject(opening.error);
            opening.onsuccess = () => {
              // Asked to close for the deletion, and does not.
              opening.result.onversionchange = () => {
                window.deletionWaits = true;
              };
              resolve(opening.result);
            };
          });
        }, `dirac-${slot}:`);
        await older.evaluate((a) => {
          window.logout = window.backendHarness.request('auth.logout', {}, a).then(
            () => 'done',
            (error) => error.message
          );
        }, account);
        await until(
          'the deletion to wait on the held store',
          () => older.evaluate(() => window.deletionWaits === true),
          30_000
        );

        const newer = await context.newPage();
        newer.on('pageerror', buildError);
        await newer.goto(builds.url('b'));
        await newer.waitForFunction(() => window.backendHarness !== undefined);
        await request(newer, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        const asked = Date.now();
        await newer.evaluate(
          ([p, server]) => {
            window.lookup = window.backendHarness.request('auth.discover', { server }, p).then(
              () => {
                window.lookedUp = Date.now();
              },
              (error) => {
                window.lookedUp = error.message;
              }
            );
          },
          [pending, homeserver]
        );
        await newer.waitForFunction(() => window.backendHarness.versions.blocked, null, {
          timeout: 20_000,
        });
        const blockedMs = Date.now() - asked;
        // Well past the time an older worker used to wait before letting go.
        await newer.waitForTimeout(Math.max(0, 20_000 - blockedMs));
        assert.equal(
          await newer.evaluate(() => window.lookedUp),
          undefined,
          'the newer worker started while the deletion still waited'
        );
        const freed = Date.now();
        await older.evaluate(() => window.heldStore.close());
        await newer.waitForFunction(() => window.lookedUp !== undefined, null, { timeout: 20_000 });
        const lookedUp = await newer.evaluate(() => window.lookedUp);
        assert.equal(typeof lookedUp, 'number', `the lookup after the deletion: ${lookedUp}`);
        assert.ok(lookedUp >= freed, 'the newer worker started before the deletion settled');
        outcome.handoverDuringDeletion = { blockedMs };
      } finally {
        await context.close();
      }
    }

    // Requests the older build's workers were given but had not answered
    // when a newer build took over: a read and writes that may be done
    // twice are asked again of the newer one, a file staged for one staged
    // there again; a write that may not is given up, saying so.
    if (homeserver && accounts.length > 0) {
      const proxy = await holdingProxy();
      const context = await browser.newContext();
      try {
        const older = await context.newPage();
        older.on('pageerror', buildError);
        await older.goto(builds.url('a'));
        await older.waitForFunction(() => window.backendHarness !== undefined);
        await request(older, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        const { account: pending } = await request(older, 'accounts.beginLogin', {});
        await request(older, 'auth.discover', { server: proxy.url }, pending);
        const { account } = await request(
          older,
          'auth.loginPassword',
          { server: proxy.url, user: accounts[0].user, password: accounts[0].password },
          pending
        );
        await until('the account syncing', async () =>
          (await listed(older)).some((a) => a.account === account && a.phase === 'ready')
        );
        const { roomId } = await request(
          older,
          'room.create',
          { request: { name: 'Move Harbor', preset: 'private_chat' } },
          account
        );
        const stateType = 'chat.dirac.test.move';
        const marker = `held-${Date.now()}`;
        const holds = {
          read: { match: (req) => req.url.includes(`dirac_hold=${marker}`) },
          write: {
            match: (req) => req.method === 'PUT' && req.url.includes(`/state/${stateType}`),
          },
          upload: { match: (req) => req.method === 'POST' && req.url.includes('/upload') },
          once: {
            match: (req, body) => req.method === 'POST' && body.includes(`Once ${marker}`),
          },
        };
        proxy.state.holds.push(...Object.values(holds));
        await older.evaluate(
          ([acc, room, type, mark]) => {
            const settle = (promise) =>
              promise.then(
                (result) => ({ ok: true, result }),
                (error) => ({ ok: false, code: error.code, message: error.message })
              );
            const h = window.backendHarness;
            /** @type {any} */ (window).moved = {
              read: settle(
                h.request(
                  'raw.request',
                  {
                    method: 'GET',
                    path: '/_matrix/client/v3/joined_rooms',
                    query: [['dirac_hold', mark]],
                  },
                  acc
                )
              ),
              write: settle(
                h.request(
                  'room.setState',
                  { roomId: room, type, stateKey: '', content: { mark } },
                  acc
                )
              ),
              upload: settle(
                h
                  .stage([...new TextEncoder().encode(`bytes of ${mark}`)], 'text/plain', acc)
                  .then((file) => h.request('media.upload', { file, mimeType: 'text/plain' }, acc))
              ),
              once: settle(h.request('room.create', { request: { name: `Once ${mark}` } }, acc)),
            };
          },
          [account, roomId, stateType, marker]
        );
        await until('the four requests held at the homeserver', () =>
          Object.values(holds).every((hold) => hold.taken)
        );

        const newer = await context.newPage();
        newer.on('pageerror', buildError);
        await newer.goto(builds.url('b'));
        await newer.waitForFunction(() => window.backendHarness !== undefined);
        await request(newer, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
        const results = await older.evaluate(async () => {
          const entries = await Promise.all(
            Object.entries(/** @type {any} */ (window).moved).map(async ([name, settled]) => [
              name,
              await settled,
            ])
          );
          return Object.fromEntries(entries);
        });
        Object.values(holds).forEach((hold) => hold.release());

        assert.ok(results.read.ok, `the read: ${JSON.stringify(results.read)}`);
        assert.ok(results.read.result.joined_rooms.includes(roomId));
        assert.ok(results.write.ok, `the write: ${JSON.stringify(results.write)}`);
        assert.ok(results.write.result.eventId);
        assert.ok(results.upload.ok, `the upload: ${JSON.stringify(results.upload)}`);
        assert.match(results.upload.result.url, /^mxc:/);
        assert.equal(results.once.ok, false, 'the room is not made twice');
        assert.equal(results.once.code, 'network');
        assert.match(results.once.message, /updated in another tab.*may or may not have been done/);
        // The write is in place, as the newer build reads it.
        const stored = await request(
          newer,
          'raw.request',
          {
            method: 'GET',
            path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${stateType}/`,
          },
          account
        );
        assert.equal(stored.mark, marker);
        await newer.evaluate((a) => window.backendHarness.removeAsUser(a), account);
        outcome.askedAgainAfterMove = true;
      } finally {
        await context.close();
        proxy.close();
      }
    }
  } finally {
    await builds.close();
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify(outcome));
} finally {
  await browser.close();
}
