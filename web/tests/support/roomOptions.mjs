// What the suites of the `room-options` harness page share: opening the page
// and reading what it sent. Where a control is on the page is each suite's
// own business, in the helpers at its top.

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openHarnessBrowser } from './harnessBrowser.mjs';

export const ROOM = '!workshop:example.org';
export const GUILD = '!guild:example.org';
export const HARBOR = '!harbor:example.org';
export const ANNEX = '!annex:example.org';
export const ME = '@me:example.org';
export const API = '/_matrix/client/v3';
/** A picture to upload, and the one the homeserver has for every address. */
export const PICTURE = fileURLToPath(new URL('../fixtures/pack-media/small.png', import.meta.url));
/** An ID as it stands in a request's path. */
export const enc = encodeURIComponent;

/** Commands that change something, on the homeserver or in the backend. */
const WRITES = new Set([
  'room.setState',
  'timeline.sendConfirmed',
  'account.arrange',
  'account.setData',
  'prefetch.setRoomChoice',
  'search.pickRoom',
  'search.forgetRoom',
  'notifications.muteRoom',
]);

/** A command in the short form the suites compare. */
const brief = ({ method, params }) => {
  switch (method) {
    case 'raw.request':
      return params.body === undefined
        ? [params.method, params.path]
        : [params.method, params.path, params.body];
    case 'room.setState':
      return ['state', params.roomId, params.type, params.stateKey, params.content];
    case 'room.getState':
      return ['read state', params.roomId, params.type, params.stateKey];
    case 'account.setData':
      return ['account data', params.roomId ?? null, params.type, params.content];
    default:
      return [method, params];
  }
};

/** Opens the page and runs `suite` on it; fails on anything the page threw. */
export const withRoomOptions = async (suite) => {
  const browser = await openHarnessBrowser(process.env.ROOM_OPTIONS_TEST_BROWSER ?? 'msedge');
  const base = process.env.ROOM_OPTIONS_TEST_URL ?? 'http://127.0.0.1:8082';
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('https://matrix.example.org/**', (route) =>
    route.fulfill({ path: PICTURE, headers: { 'access-control-allow-origin': '*' } })
  );
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const refused = new Set();
  let seen = 0;

  const calls = async () => (await page.evaluate(() => window.mockBackend.calls())).slice(seen);
  const isWrite = ({ method, params }) =>
    WRITES.has(method) || (method === 'raw.request' && params.method !== 'GET');
  const sent = async () => (await calls()).filter(isWrite).map(brief);
  /** Everything asked for and sent, in order. */
  const traffic = async () =>
    (await calls())
      .filter((call) => isWrite(call) || ['raw.request', 'room.getState'].includes(call.method))
      .map(brief);

  const harness = {
    page,
    errors,
    sent,
    traffic,
    calls,
    /** Forgets what was sent until now. */
    forget: async () => {
      seen += (await calls()).length;
    },
    mount: async (options = {}) => {
      seen = 0;
      await page.evaluate((given) => window.roomOptions.mount(given), options);
    },
    /**
     * Waits until the page has sent as many writes as expected, then checks
     * them. The wait for the answers of all requests makes a write too many
     * visible.
     */
    expectSent: async (expected, message) => {
      await harness.until(async () => (await sent()).length >= expected.length, message);
      await harness.settled();
      assert.deepEqual(await sent(), expected, message);
      await harness.forget();
    },
    /** Waits until every command has its answer, and the page showed it. */
    settled: async () => {
      await page.waitForFunction(() => {
        const { answered, calls: all } = window.mockBackend;
        return answered() === all().length;
      });
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
          })
      );
      await page.waitForFunction(() => {
        const { answered, calls: all } = window.mockBackend;
        return answered() === all().length;
      });
    },
    until: async (check, message = 'what was waited for') => {
      const end = Date.now() + 10_000;
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        if (await check()) return;
        if (Date.now() > end) {
          // eslint-disable-next-line no-await-in-loop
          assert.fail(`Never came: ${message}. Sent: ${JSON.stringify(await sent())}`);
        }
        // eslint-disable-next-line no-await-in-loop
        await page.waitForTimeout(25);
      }
    },
    fail: (what, message = 'Refused by the homeserver', status = 403) => {
      refused.add(message);
      return page.evaluate(
        (given) => window.roomOptions.fail(given.what, given.message, given.status),
        { what, message, status }
      );
    },
    heal: () => page.evaluate(() => window.roomOptions.heal()),
    hold: (what) => page.evaluate((given) => window.roomOptions.hold(given), what),
    release: () => page.evaluate(() => window.roomOptions.release()),
    remoteState: (type, content, stateKey = '') =>
      page.evaluate(
        (given) => window.roomOptions.remoteState(given.type, given.content, given.stateKey),
        { type, content, stateKey }
      ),
    remoteAccount: (type, content) =>
      page.evaluate((given) => window.roomOptions.remoteAccount(given.type, given.content), {
        type,
        content,
      }),
    stored: (key) => page.evaluate((given) => window.roomOptions.stored(given), key),
  };

  const failed = [];
  /** One behavior; the next ones run also when it fails. */
  harness.check = async (name, body) => {
    try {
      await body();
    } catch (error) {
      failed.push(name);
      // What the page showed says more than the failure.
      const shown = await page.evaluate(() => document.body.innerText).catch(() => '');
      const said = shown.replace(/\s+/g, ' ').slice(0, 1200);
      console.error(`FAILED ${name}\n${error.stack}\nPAGE ${said}`);
    }
  };

  try {
    await page.goto(`${base}/tests/room-options.html`);
    await page.waitForFunction(() => window.roomOptions);
    await suite(harness);
    assert.deepEqual(failed, []);
    assert.deepEqual(await page.evaluate(() => window.roomOptions.unhandled()), []);
    // A refusal a suite asked for may reach the console as well.
    assert.deepEqual(
      errors.filter((message) => !refused.has(message)),
      []
    );
  } finally {
    await browser.close();
  }
};
