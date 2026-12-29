// A homeserver that is slow in bursts, refuses a request now and then, or
// renews sessions the way an authentication service that delegates to MAS
// does, is no lost connection: the app keeps quiet about it. One account,
// signed in through a proxy that misbehaves on demand
// (`support/faultProxy.mjs`):
//
// - one sync request answered 429, 502, cut off, or held 15 seconds, or
//   every request answered 429 "Server is unavailable" for two or seven
//   seconds: no "Connection lost" banner at all, and a friend's message
//   still arrives;
// - the access token stops working at once ("Token is not active") while the
//   renewal is held 8 seconds, and a room with an image nobody has loaded yet
//   is opened right then: the image shows once the session is renewed,
//   without a press of Retry, and no banner shows;
// - the homeserver cannot be reached for 40 seconds, its connections cut, a
//   while after a single refused request: "Connection lost." shows, stays
//   without a gap until the homeserver is back, and is gone within 10 seconds
//   of that;
// - every request answered 429 "Server is unavailable", or 503 as by a proxy
//   whose homeserver is down, for 90 seconds: nothing shows for the first
//   minute, then the line that the homeserver is not answering normally,
//   which stays without a gap and goes once a request is answered.
//   "Connection lost." never shows;
// - the room list's sync is answered at once with nothing new for three
//   seconds, over and over: it is asked for a few times a second, no banner
//   shows, and the next message shows soon after.
//
// It needs what the `app` suite needs, and two accounts. `CONNECTION_FLAP_ONLY`
// names the steps to run (refused, renewal, outage, refusing, repeating).

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';
import { faultProxy } from './support/faultProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const only = process.env.CONNECTION_FLAP_ONLY?.split(',');
const runs = (step) => !only || only.includes(step);

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** How long the page is watched for a banner after a single fault. */
const QUIET_MS = 12_000;
/** What the app says of a homeserver that answers, but only refusals. */
const BUSY = /^Your homeserver isn’t responding as expected/;
/** The sliding sync endpoint. */
const SYNC = '/org\\.matrix\\.simplified_msc3575/sync$';

const proxy = await faultProxy(homeserver);
const errors = [];

/** Waits until the proxy has met `fault` once, then lets everything pass again. */
const once = async (faults, fault) => {
  const from = proxy.log.length;
  proxy.faults = faults;
  await eventually(() => proxy.log.slice(from).some((entry) => entry.fault === fault), PATIENCE);
  proxy.faults = {};
};

/** The banners the page showed since the last call, with how long each stayed. */
const banners = (page) =>
  page.evaluate(() => {
    const seen = Reflect.get(window, 'bannerLog');
    const shown = seen.closed.splice(0);
    if (seen.current) shown.push({ ...seen.current, open: true });
    return shown;
  });

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const room = await friend.createRoom({
    name: 'Breakwater',
    preset: 'private_chat',
    invite: [me.userId],
  });
  await me.join(room);
  await friend.send(room, 'before the weather');
  // A second room with an image, for the renewal: there from the start, so
  // that the step does not wait on a room joined while signed in.
  const harbor = await friend.createRoom({
    name: 'Harbor',
    preset: 'private_chat',
    invite: [me.userId],
  });
  await me.join(harbor);
  const mxc = await friend.upload(png(64, [30, 120, 200]));
  await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.image',
    body: 'harbor.png',
    url: mxc,
    info: { mimetype: 'image/png', w: 64, h: 64, size: 200 },
  });

  const context = page.context();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [proxy.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  // Every banner, however short, from a watch of the page's text.
  await context.addInitScript(() => {
    /** @type {{ closed: object[], current: { text: string, at: number } | undefined }} */
    const log = { closed: [], current: undefined };
    Reflect.set(window, 'bannerLog', log);
    const look = () => {
      const text = /(Connection lost\.|Your homeserver isn’t responding as expected)[^\n]*/.exec(
        document.body?.innerText ?? ''
      )?.[0];
      const now = Date.now();
      if (log.current && log.current.text !== text) {
        log.closed.push({ ...log.current, ms: now - log.current.at });
        log.current = undefined;
      }
      if (text && !log.current) log.current = { text, at: now };
    };
    new MutationObserver(look).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    setInterval(look, 50);
  });
  await goOnUnverified(page);
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
  await page.getByText('Breakwater', { exact: true }).first().click(PATIENCE);
  await page.getByText('before the weather').waitFor(PATIENCE);
  await sleep(3_000);
  assert.deepEqual(await banners(page), [], 'a banner while signing in');

  if (runs('refused')) {
    const kinds = [
      { name: '429', faults: { tooManyShare: 1, paths: SYNC }, fault: 'limit' },
      { name: '502', faults: { badGatewayShare: 1, paths: SYNC }, fault: 'bad-gateway' },
      { name: 'cut', faults: { resetShare: 1, paths: SYNC }, fault: 'reset' },
      { name: 'slow', faults: { delayMs: [15_000, 15_000], paths: SYNC }, fault: undefined },
      { name: 'burst', faults: { overloadShare: 1 }, fault: 'overload', forMs: 2_000 },
      { name: 'longer burst', faults: { overloadShare: 1 }, fault: 'overload', forMs: 7_000 },
    ];
    for (const kind of kinds) {
      if (kind.forMs) {
        // Everything refused for a while, from the first refusal on.
        const from = proxy.log.length;
        proxy.faults = kind.faults;
        await eventually(
          () => proxy.log.slice(from).some((entry) => entry.fault === kind.fault),
          PATIENCE
        );
        await sleep(kind.forMs);
        proxy.faults = {};
      } else if (kind.fault) {
        await once(kind.faults, kind.fault);
      } else {
        // Holds one sync answer back, by holding every one for a moment.
        const from = proxy.log.length;
        proxy.faults = kind.faults;
        await eventually(
          () =>
            proxy.log.slice(from).some((entry) => /sync$/.test(entry.path) && entry.ms >= 15_000),
          PATIENCE
        );
        proxy.faults = {};
      }
      await sleep(QUIET_MS);
      const text = `after one ${kind.name}`;
      await friend.send(room, text);
      await page.getByText(text).waitFor(PATIENCE);
      assert.deepEqual(await banners(page), [], `a banner for one sync request ${kind.name}`);
      console.log(`refused ${kind.name}: no banner`);
    }
  }

  if (runs('renewal') && !proxy.renewable()) {
    // Without a refresh token a refused token ends the session: nothing to renew.
    console.log('renewal: skipped, the homeserver handed out no refresh token');
  } else if (runs('renewal')) {
    await page.getByText('Harbor', { exact: true }).first().waitFor(PATIENCE);
    await sleep(2_000);
    // As MAS: a renewal revokes the token it replaces, and is slow.
    proxy.tokens = { revokeOnRefresh: true };
    proxy.faults = { delayMs: [8_000, 8_000], paths: '/refresh$', spareRefresh: false };
    const from = proxy.log.length;
    proxy.revoke();
    await page.getByText('Harbor', { exact: true }).first().click(PATIENCE);
    const image = page.getByRole('button', { name: 'harbor.png', exact: true });
    await eventually(
      () => image.evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false),
      { timeout: 40_000 }
    ).catch(async () => {
      const retry = await page.getByRole('button', { name: 'Retry' }).count();
      const media = proxy.log
        .slice(from)
        .filter((entry) => /\/media\//.test(entry.path))
        .map((entry) => `${entry.status} ${entry.fault ?? ''}`);
      assert.fail(`the image did not show (Retry buttons: ${retry}, media answers: ${media})`);
    });
    proxy.faults = {};
    await friend.send(harbor, 'after the renewal');
    await page.getByText('after the renewal').waitFor(PATIENCE);
    assert.deepEqual(await banners(page), [], 'a banner for a session renewal');
    const refreshes = proxy.log.slice(from).filter((entry) => entry.fault === 'refresh').length;
    console.log(`renewal: image shown, no banner, ${refreshes} refresh(es)`);
    proxy.tokens = undefined;
  }

  if (runs('outage')) {
    await page.getByText('Breakwater', { exact: true }).first().click(PATIENCE);
    await page.getByText('before the weather').waitFor(PATIENCE);
    // One sync request refused first: the homeserver is asked whether it can
    // be reached, without a token, and a browser keeps that answer. It must
    // not stand in for the asking while the homeserver is down.
    await once({ badGatewayShare: 1, paths: SYNC }, 'bad-gateway');
    await sleep(8_000);
    await banners(page);
    proxy.faults = { resetShare: 1 };
    proxy.drop();
    const cut = Date.now();
    await page.getByText(/^Connection lost\./).waitFor(PATIENCE);
    const shownAfter = Date.now() - cut;
    await sleep(Math.max(0, 40_000 - (Date.now() - cut)));
    const during = await banners(page);
    proxy.faults = {};
    const back = Date.now();
    await page.getByText(/^Connection lost\./).waitFor({ state: 'detached', timeout: 60_000 });
    const goneAfter = Date.now() - back;
    assert.equal(during.length, 1, `one banner without a gap: ${JSON.stringify(during)}`);
    assert.match(during[0].text, /^Connection lost\./);
    assert.ok(shownAfter < 20_000, `the banner showed ${shownAfter} ms after the cut`);
    assert.ok(
      goneAfter < 10_000,
      `the banner stayed ${goneAfter} ms after the homeserver was back`
    );
    await friend.send(room, 'after the outage');
    await page.getByText('after the outage').waitFor(PATIENCE);
    console.log(`outage: banner after ${shownAfter} ms, gone ${goneAfter} ms after the return`);
  }

  if (runs('refusing')) {
    const kinds = [
      { name: '429', faults: { overloadShare: 1 }, fault: 'overload' },
      { name: '503', faults: { unavailableShare: 1 }, fault: 'unavailable' },
    ];
    for (const kind of kinds) {
      await page.getByText('Breakwater', { exact: true }).first().click(PATIENCE);
      await page.getByText('before the weather').waitFor(PATIENCE);
      await sleep(3_000);
      await banners(page);
      const from = proxy.log.length;
      proxy.faults = kind.faults;
      // The refusals count from the first request refused, whichever that is:
      // the others, the syncs too, wait for one at a time to be served. The
      // sync request under way is still answered, half a minute later at the
      // most, and brings what there is: then they count from there, for each
      // of the two syncs by itself.
      const sync = new RegExp(SYNC);
      const counted = () => {
        const log = proxy.log.slice(from);
        const refused = log.find((entry) => entry.fault === kind.fault);
        const served = log.filter((entry) => entry.status === 200 && sync.test(entry.path));
        const start = refused && Date.parse(refused.at);
        const ends = served.map((entry) => Date.parse(entry.at) + entry.ms);
        return refused && { first: start, last: Math.max(start, ...ends) };
      };
      await eventually(counted, PATIENCE);
      await page.getByText(BUSY).waitFor({ timeout: 110_000 });
      const { first, last } = counted();
      const shownAfter = Date.now() - first;
      const shownAfterLast = Date.now() - last;
      await sleep(Math.max(0, 90_000 - (Date.now() - last)));
      const during = await banners(page);
      proxy.faults = {};
      const back = Date.now();
      await page.getByText(BUSY).waitFor({ state: 'detached', timeout: 60_000 });
      const goneAfter = Date.now() - back;
      assert.ok(
        shownAfter >= 58_000 && shownAfterLast <= 66_000,
        `the line for ${kind.name} refusals showed ${shownAfter} ms after the first one, ${shownAfterLast} ms after the last sync served`
      );
      assert.equal(
        during.length,
        1,
        `one line without a gap (${kind.name}): ${JSON.stringify(during)}`
      );
      assert.match(during[0].text, BUSY);
      // A refused sync is asked for again every half a minute at the most.
      assert.ok(goneAfter < 33_000, `the line stayed ${goneAfter} ms after the refusals ended`);
      const text = `after the ${kind.name} refusals`;
      await friend.send(room, text);
      await page.getByText(text).waitFor(PATIENCE);
      console.log(
        `refusing ${kind.name}: line after ${shownAfter} ms, gone ${goneAfter} ms after the return`
      );
    }
  }

  if (runs('repeating')) {
    await page.getByText('Breakwater', { exact: true }).first().click(PATIENCE);
    await page.getByText('before the weather').waitFor(PATIENCE);
    await banners(page);
    /** How long a message takes from being sent to being shown. */
    const shows = async (text) => {
      const sent = Date.now();
      await friend.send(room, text);
      await page.getByText(text, { exact: true }).waitFor(PATIENCE);
      return Date.now() - sent;
    };
    // Messages one after the other are news each time: none of them waits.
    const took = [];
    for (let n = 0; n < 20; n += 1) {
      took.push(await shows(`ordinary ${n}`));
    }
    took.sort((a, b) => a - b);
    const from = proxy.log.length;
    proxy.faults = { repeatShare: 1 };
    // Ends the long poll that is there. Whether it still shows depends on
    // what else ended it.
    await friend.send(room, 'the last news');
    const repeated = (entry) => entry.fault === 'repeated';
    await eventually(() => proxy.log.slice(from).some(repeated), PATIENCE);
    await sleep(3_000);
    const asked = proxy.log.slice(from).filter(repeated).length;
    proxy.faults = {};
    const next = await shows('the next news');
    console.log(
      `repeating: ${asked} requests in 3 s, the next message after ${next} ms, ` +
        `an ordinary one after ${took[10]} ms (at most ${took[19]} ms)`
    );
    assert.ok(asked >= 5 && asked <= 20, `${asked} requests in 3 s of repeated answers`);
    assert.ok(next < 2_000, `the next message showed after ${next} ms`);
    assert.deepEqual(await banners(page), [], 'a banner for repeated answers');
  }
};

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(String(error)));
  await run(page);
  assert.deepEqual(errors, [], 'page errors');
  console.log('connection-flap: all steps passed');
} finally {
  proxy.close();
  await browser.close();
}
