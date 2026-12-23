// The line above a reply that shows the message it answers, in the real app
// against a real homeserver, for messages older than all the room shows at
// first: through a proxy that turns fetches down as too many (with a delay to
// wait), refuses a message alone and fails its context for a while, holds an
// answer across the message's deletion, answers with another message than
// the one asked for; in a pinned message's card when the message is deleted;
// after a reload; and for a message the homeserver does not have. Needs two
// accounts; see the README.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';
import { holdRequests, matrixProxy } from './support/matrixProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
// REPLY_FETCH_ONLY=limit,context,redaction,mismatch,competing,missing,pinned,pinned-old,reload,teardown
// runs only those steps; so does the same list in `tmp/reply-fetch-only`.
const onlyFile = new URL('../tmp/reply-fetch-only', import.meta.url);
const only = (
  process.env.REPLY_FETCH_ONLY ??
  (existsSync(onlyFile) ? readFileSync(onlyFile, 'utf8').trim() : '')
)
  .split(',')
  .filter(Boolean);
const runs = (step) => only.length === 0 || only.includes(step);
const LIMITED = 6;
// Far more than a room opened loads by itself, so that the questions before them
// have to be asked for.
const FILLERS = 400;
// How many of the newest pins the pinned timeline loads (the SDK's default).
const PINNED_LOADED = 128;
const FAILED = 'Failed to load message';
const DELETED = 'This message has been deleted';
// What a rate limit asks the app to wait, longer than its own first pause.
const WAIT_MS = 1500;

/**
 * What the proxy does with a request for one event (`event`) or its context
 * (`context`), by event ID: an answer of its own, or nothing to forward it;
 * `held` runs once the homeserver answered, before the answer goes on.
 * @type {Map<string, { event?: () => Promise<any>, context?: () => Promise<any>, held?: () => Promise<void> }>}
 */
const rules = new Map();
/** @type {{ kind: string, eventId: string, at: number }[]} */
const requests = [];
const asked = (url) => {
  const match = /\/rooms\/[^/]+\/(event|context)\/([^/?]+)$/.exec(url.pathname);
  return match ? { kind: match[1], eventId: decodeURIComponent(match[2]) } : undefined;
};
const proxy = await matrixProxy(
  homeserver,
  async (method, url) => {
    const request = method === 'GET' ? asked(url) : undefined;
    if (!request) return undefined;
    requests.push({ ...request, at: Date.now() });
    const rule = rules.get(request.eventId)?.[request.kind];
    return rule ? rule() : undefined;
  },
  async (method, url) => {
    const request = method === 'GET' ? asked(url) : undefined;
    if (request?.kind === 'event') await rules.get(request.eventId)?.held?.();
  }
);
const requestsFor = (eventId, kind = 'event') =>
  requests.filter((request) => request.eventId === eventId && request.kind === kind);

const limited = () => ({
  status: 429,
  body: { errcode: 'M_LIMIT_EXCEEDED', error: 'Too many requests', retry_after_ms: WAIT_MS },
});

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  const room = await friend.createRoom({ name: 'Replies', preset: 'public_chat' });
  await me.join(room);
  const questions = [];
  for (let index = 1; index <= 10; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    questions.push(await friend.send(room, `Old question ${index}`));
  }
  const question = (index) => questions[index - 1];
  // Far more than the room shows when it opens.
  // A message pinned before more than the pinned timeline loads (see the
  // "pinned-old" step).
  const oldPin = await friend.send(room, 'Old pinned words');
  // A message two views quote at once (see the "competing" step).
  const shared = await friend.send(room, 'Shared question');
  let latest;
  let filler;
  const fillers = [];
  for (let index = 1; index <= FILLERS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    latest = await friend.send(room, `filler ${index}`);
    filler ??= latest;
    fillers.push(latest);
  }
  const answer = (body, eventId) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.relates_to': { 'm.in_reply_to': { event_id: eventId } },
    });
  const answers = [];
  for (let index = 1; index <= 10; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    answers.push(await answer(`Answer ${index}`, question(index)));
  }
  // A reply to an event the homeserver does not have.
  const sharedAnswer = await answer('Shared answer', shared);
  const nowhere = `$${'N'.repeat(43)}`;
  latest = await answer('Answer to nothing', nowhere);
  await me.readUpTo(room, latest);

  // Questions 1 to 6: each first fetch is turned down as too many, with a
  // delay to wait. The second fetch of the first is held while the suite
  // looks at its line.
  const second = holdRequests();
  for (let index = 1; index <= LIMITED; index += 1) {
    let calls = 0;
    rules.set(question(index), {
      event: async () => {
        calls += 1;
        if (calls === 1) return limited();
        if (index === 1 && calls === 2) await second.pending;
        return undefined;
      },
    });
  }
  // Question 7: the homeserver refuses it alone, and fails its context twice.
  let contextCalls = 0;
  rules.set(question(7), {
    event: async () => ({ status: 404, body: { errcode: 'M_NOT_FOUND', error: 'Not found' } }),
    context: async () => {
      contextCalls += 1;
      return contextCalls <= 2
        ? { status: 503, body: { errcode: 'M_UNKNOWN', error: 'Service unavailable' } }
        : undefined;
    },
  });
  // Question 8: the homeserver's answer is held until the question is
  // deleted, then given as it was.
  const stale = holdRequests();
  rules.set(question(8), { held: () => stale.pending });
  // The shared question: its answer is held until the "competing" step,
  // and the answer is pinned from the start.
  await friend.setState(room, 'm.room.pinned_events', '', { pinned: [sharedAnswer] });
  const sharedHold = holdRequests();
  rules.set(shared, { held: () => sharedHold.pending });
  // Question 9: answered with another message.
  rules.set(question(9), {
    event: async () => ({
      status: 200,
      body: {
        event_id: filler,
        room_id: room,
        type: 'm.room.message',
        sender: friend.userId,
        origin_server_ts: Date.now(),
        content: { msgtype: 'm.text', body: 'Not the one asked for' },
      },
    }),
    context: async () => ({ status: 404, body: { errcode: 'M_NOT_FOUND', error: 'Not found' } }),
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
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
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  await goOnUnverified(page);

  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${room}"]`).first().waitFor(PATIENCE);

  const timeline = page.getByTestId('timeline');
  const pinsList = page.getByRole('complementary', { name: 'Pinned Messages' });
  const row = (text) =>
    timeline.locator('[data-item-id]').filter({ has: page.getByText(text, { exact: true }) });
  const line = (index) =>
    row(`Answer ${index}`).locator(`button[data-event-id="${question(index)}"]`);
  const text = async (locator) => (await locator.textContent().catch(() => null)) ?? '';

  // Each of `indexes` ends up showing its question, and none says it failed
  // on the way: one not fetched yet shows its placeholder.
  const answered = async (when, indexes) => {
    const failedOnTheWay = new Set();
    await eventually(
      async () => {
        let shown = 0;
        // eslint-disable-next-line no-restricted-syntax
        for (const index of indexes) {
          // eslint-disable-next-line no-await-in-loop
          const now = await text(line(index));
          if (now.includes(FAILED)) failedOnTheWay.add(index);
          if (now.includes(`Old question ${index}`)) shown += 1;
        }
        return shown === indexes.length;
      },
      { timeout: 90_000, every: 100 }
    ).catch((error) => {
      throw new Error(
        `${when}: the reply lines did not all show their questions (${error.message}); failed: ${[
          ...failedOnTheWay,
        ].join(', ')}`
      );
    });
    assert.deepEqual([...failedOnTheWay], [], `${when}: reply lines said they failed to load`);
  };
  const first6 = [1, 2, 3, 4, 5, 6];

  await page.goto(`${base}/#/home/${encodeURIComponent(room)}/`);
  await row('Answer to nothing').waitFor(PATIENCE);

  if (runs('limit')) {
    // While the first question's second fetch is held, its line shows the
    // placeholder: no question, no failure, no sender.
    await eventually(async () => requestsFor(question(1)).length >= 2, PATIENCE);
    assert.equal((await text(line(1))).trim(), '', 'a line being fetched shows its placeholder');
    await delay(500);
    assert.equal((await text(line(1))).trim(), '', 'a line being fetched keeps its placeholder');
    second.release();
    await answered('first open', first6);
    // Each was fetched again only after the delay the homeserver asked for.
    // eslint-disable-next-line no-restricted-syntax
    for (const index of first6) {
      const [refused, again] = requestsFor(question(index));
      assert.ok(again, `question ${index} was fetched again`);
      assert.ok(
        again.at - refused.at >= WAIT_MS - 100,
        `question ${index} was fetched again after ${again.at - refused.at} ms, not ${WAIT_MS}`
      );
    }
  } else second.release();

  if (runs('context')) {
    // A message the homeserver refuses alone comes from its context, also
    // after the context failed for a while.
    await answered('refused alone, context failing first', [7]);
    assert.ok(contextCalls >= 3, `the context was asked for ${contextCalls} times`);
  }

  if (runs('redaction')) {
    // A message deleted while its fetch was answered shows deleted, never its
    // words, also when the answer that still has them arrives afterwards.
    await eventually(async () => requestsFor(question(8)).length >= 1, PATIENCE);
    await friend.put(
      `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(question(8))}/${Date.now()}`,
      {}
    );
    // The app has the deletion once it has what was sent after it.
    await friend.send(room, 'After the deletion');
    await timeline.getByText('After the deletion', { exact: true }).waitFor(PATIENCE);
    stale.release();
    await line(8).getByText(DELETED).waitFor(PATIENCE);
    for (let look = 0; look < 15; look += 1) {
      // eslint-disable-next-line no-await-in-loop
      const now = await text(line(8));
      assert.ok(!now.includes('Old question 8'), 'a deleted message never shows its words');
      // eslint-disable-next-line no-await-in-loop
      await delay(200);
    }
  } else stale.release();

  if (runs('mismatch')) {
    // An answer with another message than the one asked for is not shown.
    await line(9).getByText(FAILED).waitFor(PATIENCE);
    assert.ok(!(await text(line(9))).includes('Not the one asked for'));
  }

  if (runs('competing')) {
    // Two views show a reply to one message: the timeline, and the pinned
    // answer's row. The fetch they share goes on when one of them closes,
    // and is not made again.
    const sharedLine = row('Shared answer').locator(`button[data-event-id="${shared}"]`);
    await eventually(async () => requestsFor(shared).length >= 1, PATIENCE);
    await page.getByRole('button', { name: 'Pinned messages' }).click();
    const card = pinsList.locator(`button[data-event-id="${shared}"]`);
    await card.waitFor(PATIENCE);
    assert.equal((await text(card)).trim(), '', 'the row waits for the same fetch');
    await page.keyboard.press('Escape');
    await pinsList.waitFor({ state: 'detached', ...PATIENCE });
    sharedHold.release();
    await sharedLine.getByText('Shared question').waitFor(PATIENCE);
    assert.equal(requestsFor(shared).length, 1, 'the shared message was fetched once');
    await page.getByRole('button', { name: 'Pinned messages' }).click();
    await card.getByText('Shared question').waitFor(PATIENCE);
    await page.keyboard.press('Escape');
    await pinsList.waitFor({ state: 'detached', ...PATIENCE });
  } else sharedHold.release();

  if (runs('missing')) {
    // Only a message the homeserver does not have is shown as failed.
    await row('Answer to nothing')
      .locator(`button[data-event-id="${nowhere}"]`)
      .getByText(FAILED)
      .waitFor(PATIENCE);
  }

  if (runs('pinned')) {
    // A pinned reply's row shows its question, and its deletion.
    await friend.setState(room, 'm.room.pinned_events', '', { pinned: [answers[9]] });
    await page.getByRole('button', { name: 'Pinned messages' }).click();
    const pinned = pinsList.locator(`button[data-event-id="${question(10)}"]`);
    await pinned.getByText('Old question 10').waitFor(PATIENCE);
    await friend.put(
      `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(question(10))}/${Date.now()}`,
      {}
    );
    await pinned.getByText(DELETED).waitFor(PATIENCE);
    await page.keyboard.press('Escape');
    await pinsList.waitFor({ state: 'detached', ...PATIENCE });
  }

  if (runs('pinned-old')) {
    // A pin older than all the pinned timeline loads is read on its own; its
    // message deleted while that read is held shows deleted, never its words.
    const held = holdRequests();
    rules.set(oldPin, { held: () => held.pending });
    await friend.setState(room, 'm.room.pinned_events', '', {
      pinned: [oldPin, ...fillers.slice(-PINNED_LOADED)],
    });
    await page.getByRole('button', { name: 'Pinned messages' }).click();
    await pinsList.getByText(`filler ${FILLERS}`, { exact: true }).waitFor(PATIENCE);
    // The oldest pin is the last row: scrolled to until it is asked for.
    await eventually(async () => {
      await pinsList.hover();
      await page.mouse.wheel(0, 4000);
      return requestsFor(oldPin).length >= 1;
    }, PATIENCE);
    await friend.put(
      `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(oldPin)}/${Date.now()}`,
      {}
    );
    await friend.send(room, 'After the pinned deletion');
    await timeline.getByText('After the pinned deletion', { exact: true }).waitFor(PATIENCE);
    held.release();
    await eventually(async () => {
      await page.mouse.wheel(0, 4000);
      return (await pinsList.getByText(DELETED).count()) > 0;
    }, PATIENCE);
    for (let look = 0; look < 15; look += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(
        // eslint-disable-next-line no-await-in-loop
        await pinsList.getByText('Old pinned words', { exact: true }).count(),
        0,
        'a pinned message deleted while it was read never shows its words'
      );
      // eslint-disable-next-line no-await-in-loop
      await delay(200);
    }
    await page.keyboard.press('Escape');
    await pinsList.waitFor({ state: 'detached', ...PATIENCE });
  }

  if (runs('reload')) {
    // Again after a reload, with the homeserver turning fetches down again.
    const before = requests.length;
    for (let index = 1; index <= LIMITED; index += 1) {
      let calls = 0;
      rules.set(question(index), {
        event: async () => {
          calls += 1;
          return calls === 1 ? limited() : undefined;
        },
      });
    }
    await page.reload();
    await row('Answer to nothing').waitFor(PATIENCE);
    await answered('after a reload', first6);
    assert.ok(
      requests.slice(before).filter((request) => request.kind === 'event').length >= LIMITED * 2,
      'the reload fetched each question again, once turned down'
    );
    await row('Answer to nothing')
      .locator(`button[data-event-id="${nowhere}"]`)
      .getByText(FAILED)
      .waitFor(PATIENCE);
    if (runs('redaction')) await line(8).getByText(DELETED).waitFor(PATIENCE);
  }
  if (runs('teardown')) {
    // Signing out while a fetch is held: the account ends cleanly, and the
    // answer that comes afterwards changes nothing.
    // A new reply to an old message the room never loaded: its fetch is
    // held.
    const teardown = holdRequests();
    const oldOne = fillers[4];
    rules.set(oldOne, { held: () => teardown.pending });
    await answer('A very late answer', oldOne);
    await eventually(async () => requestsFor(oldOne).length >= 1, PATIENCE);
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'Logout', exact: true }).click();
    await page
      .getByTestId('logout-dialog')
      .getByRole('button', { name: 'Logout', exact: true })
      .click();
    await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    teardown.release();
    await delay(2000);
    assert.ok(
      await page.locator('input[name="usernameInput"]').isVisible(),
      'the sign-in page stays after the held answer'
    );
    assert.deepEqual(errors, [], 'no page error after signing out during a fetch');
  }
  await context.close();
};

try {
  try {
    await run();
  } catch (error) {
    const shown = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    console.error(['PAGE', shown.slice(-2500)].join(': '));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      olderThanTheWindow: true,
      placeholderWhileFetched: true,
      waitsAsAsked: true,
      contextAfterRefusal: true,
      deletedDuringFetch: true,
      otherEventRefused: true,
      sharedByTwoViews: true,
      pinnedDeletion: true,
      olderPinDeletedWhileRead: true,
      afterReload: true,
      signedOutDuringAFetch: true,
      missingFails: true,
    })
  );
} finally {
  await browser.close();
  proxy.close();
}
