// The line above a reply that shows the message it answers, in the real app
// against a real homeserver, when that message is loaded after the reply:
// replies at the end of a room to messages further up, and replies right
// below the message they answer, shown once the timeline pages back to them,
// and again after a reload, when the timeline is built anew. Needs two
// accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';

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
const QUESTIONS = 4;
const FILLERS = 60;
const PAIRS = 20;
const FAILED = 'Failed to load message';

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  const room = await friend.createRoom({ name: 'Replies', preset: 'public_chat' });
  await me.join(room);
  const answer = (body, eventId) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.relates_to': { 'm.in_reply_to': { event_id: eventId } },
    });
  // Questions at the start, answered by replies right below them.
  const pairs = [];
  for (let index = 1; index <= PAIRS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const said = await friend.send(room, `Remark ${index}`);
    // eslint-disable-next-line no-await-in-loop
    await answer(`Reply to remark ${index}`, said);
    pairs.push(said);
  }
  const questions = [];
  for (let index = 1; index <= QUESTIONS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    questions.push(await friend.send(room, `Old question ${index}`));
  }
  // More than the room shows when it opens.
  for (let index = 1; index <= FILLERS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(room, `filler ${index}`);
  }
  let latest;
  for (let index = 1; index <= QUESTIONS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    latest = await answer(`Answer ${index}`, questions[index - 1]);
  }
  await me.readUpTo(room, latest);

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  await goOnUnverified(page);

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${room}"]`).first().waitFor(PATIENCE);

  const timeline = page.getByTestId('timeline');
  const row = (text) =>
    timeline.locator('[data-item-id]').filter({ has: page.getByText(text, { exact: true }) });
  const line = (text, eventId) => row(text).locator(`button[data-event-id="${eventId}"]`);
  const text = async (locator) => (await locator.textContent().catch(() => null)) ?? '';
  const toTop = () =>
    eventually(
      async () => {
        await timeline.evaluate((scroll) => {
          // eslint-disable-next-line no-param-reassign
          scroll.scrollTop = 0;
        });
        return (await row('Remark 1').count()) > 0;
      },
      { timeout: 90_000, every: 400 }
    );
  const toEnd = async () => {
    const jump = page.getByText('Jump to Latest');
    if (await jump.isVisible()) await jump.click();
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight;
    });
  };

  // Every reply right below its remark shows it, once the timeline holds
  // both: none says it failed.
  const pairsShown = async (when) => {
    await eventually(
      async () => {
        for (let index = 1; index <= PAIRS; index += 1) {
          // eslint-disable-next-line no-await-in-loop
          const now = await text(line(`Reply to remark ${index}`, pairs[index - 1]));
          if (!now.includes(`Remark ${index}`)) return false;
        }
        return true;
      },
      { timeout: 30_000, every: 200 }
    ).catch(async () => {
      const shown = [];
      for (let index = 1; index <= PAIRS; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        shown.push(await text(line(`Reply to remark ${index}`, pairs[index - 1])));
      }
      assert.fail(`${when}: replies right below their remarks show ${JSON.stringify(shown)}`);
    });
  };
  // Every answer at the end shows its question, which the timeline loaded
  // after it.
  const answersShown = async (when) => {
    await eventually(
      async () => {
        for (let index = 1; index <= QUESTIONS; index += 1) {
          // eslint-disable-next-line no-await-in-loop
          const now = await text(line(`Answer ${index}`, questions[index - 1]));
          if (!now.includes(`Old question ${index}`)) return false;
        }
        return true;
      },
      { timeout: 30_000, every: 200 }
    ).catch(async () => {
      const shown = [];
      for (let index = 1; index <= QUESTIONS; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        shown.push(await text(line(`Answer ${index}`, questions[index - 1])));
      }
      assert.fail(`${when}: answers show ${JSON.stringify(shown)}`);
    });
    for (let index = 1; index <= QUESTIONS; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.ok(!(await text(line(`Answer ${index}`, questions[index - 1]))).includes(FAILED));
    }
  };

  await page.goto(`${base}/#/home/${encodeURIComponent(room)}/`);
  await row('Answer 1').waitFor(PATIENCE);
  await toTop();
  await pairsShown('paged back to the start');
  await toEnd();
  await row('Answer 1').waitFor(PATIENCE);
  await answersShown('after paging back to the questions');

  // Again after a reload: the timeline is built anew from what this device
  // keeps.
  await page.reload();
  await row('Answer 1').waitFor(PATIENCE);
  await toTop();
  await pairsShown('after a reload, paged back to the start');
  await toEnd();
  await row('Answer 1').waitFor(PATIENCE);
  await answersShown('after a reload');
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
      pairsRightBelow: true,
      pagedBackToQuestion: true,
      afterReload: true,
    })
  );
} finally {
  await browser.close();
}
