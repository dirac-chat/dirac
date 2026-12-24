// Two devices of one account verify each other by emoji, in the real app
// against a real homeserver, while a proxy loses one step of it at a time:
// the homeserver refuses it, or takes it and the connection drops before its
// answer. A step lost once is sent again without the user, on either side,
// and both finish. One the homeserver fails for longer is told, with Try
// Again, which goes on; one it fails to the end, or refuses each time, ends
// the verification on both sides, which both say so.
// It needs what the `app` suite needs; see the README.

/* eslint-disable no-await-in-loop, no-restricted-syntax */
import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright-core';
import { matrixProxy } from './support/matrixProxy.mjs';
import {
  askFirst,
  dialogOf,
  emojis,
  inPhase,
  PATIENCE,
  press,
  verifyingDevices,
} from './support/verifying.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const engines = { chromium, firefox };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
if (browserName === 'webkit') {
  console.log("skipped: Playwright shows no requests of WebKit's workers, which sign in");
  process.exit(0);
}
const browser = await (engines[browserName]
  ? engines[browserName].launch({ headless: true })
  : chromium.launch({ channel: browserName, headless: true }));

/** Which device an access token is of. */
const deviceOf = new Map();
/**
 * What is lost: the step `kind` of the device `from`, `left` times, `how`:
 * `refused`, `failed`, as while the homeserver restarts, or `cut` once the
 * homeserver took it.
 */
let loss;
const sent = [];
const cut = new Set();
const proxy = await matrixProxy(
  homeserver,
  (method, url, headers) => {
    const kind = url.pathname.match(/\/sendToDevice\/m\.key\.verification\.([^/]+)/)?.[1];
    if (method !== 'PUT' || !kind) return undefined;
    const from = deviceOf.get(headers.authorization);
    sent.push(`${from} ${kind}`);
    if (!loss || loss.kind !== kind || loss.from !== from || loss.left < 1) return undefined;
    loss.left -= 1;
    sent.push(loss.how);
    if (loss.how === 'cut') {
      cut.add(url.pathname);
      return undefined;
    }
    if (loss.how === 'failed')
      return { status: 502, body: { errcode: 'M_UNKNOWN', error: 'Not now' } };
    return { status: 403, body: { errcode: 'M_FORBIDDEN', error: 'Not now' } };
  },
  (method, url) => {
    if (cut.delete(url.pathname)) throw new Error('the connection dropped');
  }
);

const errors = [];
const pages = [];
const { newDevice } = verifyingDevices({
  browser,
  base,
  homeserver: proxy.url,
  account: accounts[0],
  signedIn: (session) => deviceOf.set(`Bearer ${session.access_token}`, session.device_id),
  opened: (page) => {
    page.on('pageerror', (error) => errors.push(error.message));
    pages.push(page);
  },
});

const FIRST = 'MMMMMMMMMM';
const failureOf = (page) => dialogOf(page).getByTestId('verification-failure');

const run = async () => {
  // The first device gives the account its identity.
  const first = await newDevice(FIRST);
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  let count = 0;

  /** A new device asks the first, with one step lost as `losing` says. */
  const verify = async (losing, steps) => {
    count += 1;
    // Either side's ID is the smaller one in turn.
    const id = `${count % 2 ? 'AAAAAAAA' : 'ZZZZZZZZ'}${count}`;
    const other = await newDevice(id);
    const from = losing.by === 'first' ? FIRST : id;
    loss = { ...losing, from };
    sent.length = 0;
    await steps(other);
    assert.ok(loss.left <= 0 || loss.left === Infinity, `${losing.kind} was lost`);
    loss = undefined;
    pages.splice(pages.indexOf(other), 1);
    await other.context().close();
    console.log(`${losing.kind} of the ${losing.by} ${losing.how}: ${sent.join(', ')}`);
  };
  const compare = async (other) => {
    await Promise.all([first, other].map((page) => inPhase(page, 'compare').waitFor(PATIENCE)));
    assert.equal(await emojis(first), await emojis(other), 'both show the same emoji');
  };
  const finish = async (other) => {
    await inPhase(first, 'done').getByText('is verified').waitFor(PATIENCE);
    await inPhase(other, 'done').getByText('This device is verified').waitFor(PATIENCE);
    for (const page of [first, other]) assert.equal(await failureOf(page).count(), 0);
    await press(first, 'Done');
  };

  for (const how of ['refused', 'cut']) {
    for (const [kind, by] of [
      ['ready', 'first'],
      ['start', 'new'],
      ['accept', 'first'],
      ['key', 'first'],
      ['key', 'new'],
      ['mac', 'first'],
      ['mac', 'new'],
      ['done', 'first'],
      ['done', 'new'],
    ]) {
      await verify({ kind, by, how, left: 1 }, async (other) => {
        await askFirst(other, first);
        await compare(other);
        await press(other, 'They Match');
        await press(first, 'They Match');
        await finish(other);
      });
    }
  }

  // Nothing gets through until the user tries again.
  await verify({ kind: 'ready', by: 'first', how: 'failed', left: Infinity }, async (other) => {
    await askFirst(other, first);
    await failureOf(first).waitFor(PATIENCE);
    loss.left = 0;
    await press(first, 'Try Again').catch(() => undefined);
    await compare(other);
    await failureOf(first).waitFor({ state: 'detached', ...PATIENCE });
    await press(other, 'They Match');
    await press(first, 'They Match');
    await finish(other);
  });
  await verify({ kind: 'mac', by: 'new', how: 'failed', left: Infinity }, async (other) => {
    await askFirst(other, first);
    await compare(other);
    await press(first, 'They Match');
    await press(other, 'They Match');
    await failureOf(other).waitFor(PATIENCE);
    loss.left = 0;
    await press(other, 'Try Again').catch(() => undefined);
    await finish(other);
  });

  // Nothing gets through to the end: neither side waits for ever.
  await verify({ kind: 'mac', by: 'new', how: 'failed', left: Infinity }, async (other) => {
    await askFirst(other, first);
    await compare(other);
    await press(first, 'They Match');
    await press(other, 'They Match');
    const ends = { timeout: 150_000 };
    await Promise.all(
      [first, other].map((page) =>
        inPhase(page, 'cancelled').getByTestId('verification-cancelled').waitFor(ends)
      )
    );
    await press(first, 'Close');
  });

  // Refused each time: both sides are told after a while.
  await verify({ kind: 'mac', by: 'new', how: 'refused', left: Infinity }, async (other) => {
    await askFirst(other, first);
    await compare(other);
    await press(first, 'They Match');
    await press(other, 'They Match');
    await Promise.all(
      [first, other].map((page) =>
        inPhase(page, 'cancelled')
          .getByText('The homeserver did not take a message of this verification.')
          .waitFor({ timeout: 30_000 })
      )
    );
    const refused = sent.filter((step) => step === 'refused').length;
    assert.ok(refused > 3 && refused < 8, `refused ${refused} times`);
    await press(first, 'Close');
  });

  assert.deepEqual(errors, []);
  return count;
};

try {
  let rounds;
  try {
    rounds = await run();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    for (const page of pages) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      console.error(`PAGE: ${text.slice(0, 1200)}`);
    }
    console.error(`LOST: ${JSON.stringify(loss)}, SENT: ${sent.join(', ')}`);
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, rounds }));
} finally {
  proxy.close();
  await browser.close();
}
