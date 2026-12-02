// Drives the inbox's list of notifications in the real app against a real
// homeserver: the unread messages the homeserver notified about, as this
// device's rules list them, all of them or the highlighted ones, and opening
// one in its room. It needs what the
// `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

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

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
let kept = true;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const localpart = me.userId.slice(1).split(':')[0];

  // Someone writes in a room the account is in, once naming it, and once
  // in a direct chat.
  const direct = await friend.createRoom({ is_direct: true, invite: [me.userId] });
  await me.join(direct);
  await me.setAccountData('m.direct', { [friend.userId]: [direct] });
  await friend.send(direct, 'Are you on the ferry?');
  const harbor = await friend.createRoom({
    name: 'Harbor',
    preset: 'public_chat',
    invite: [me.userId],
  });
  await me.join(harbor);
  await friend.send(harbor, 'The ferry is late again');
  const mention = await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: `${localpart}: can you take the next one?`,
    'm.mentions': { user_ids: [me.userId] },
  });

  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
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

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${harbor}"]`).waitFor(PATIENCE);

  // Without invites, the inbox opens on the notifications.
  await page.getByTestId('inbox-tab').click();
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const unsupported = list.getByText('does not keep a list of notifications');
  const group = list.locator(`[data-testid="search-result-group"][data-room-id="${harbor}"]`);
  const directGroup = list.locator(`[data-testid="search-result-group"][data-room-id="${direct}"]`);
  await Promise.race([group.waitFor(PATIENCE), unsupported.waitFor(PATIENCE)]);
  if ((await unsupported.count()) > 0) {
    // Some homeservers keep no such list; the page says so and that is all.
    kept = false;
    assert.deepEqual(errors, []);
    return;
  }

  // By the default rules, a message in a direct chat notifies, and in a
  // group only the one that names the account does: the other only marks
  // the room unread. Each is listed with who wrote it.
  const results = group.getByTestId('search-result');
  const directResults = directGroup.getByTestId('search-result');
  await eventually(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click();
    return (await results.count()) === 1 && (await directResults.count()) === 1;
  }, PATIENCE);
  await results.first().getByText('can you take the next one?', { exact: false }).waitFor();
  await directResults.first().getByText('Are you on the ferry?').waitFor();
  assert.equal(await group.getByText('The ferry is late again').count(), 0);

  // Both ping by the default rules (every message in a direct chat is a
  // mention), so "Highlighted" keeps both.
  await list.getByText('Highlighted', { exact: true }).click();
  await eventually(
    async () => (await results.count()) === 1 && (await directResults.count()) === 1,
    PATIENCE
  );
  await results.first().getByText('can you take the next one?', { exact: false }).waitFor();

  // A notification opens its room at the message.
  await results.first().getByText('Open', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Harbor', { exact: true }).waitFor(PATIENCE);
  await eventually(
    () => page.url().includes(encodeURIComponent(mention)) || page.url().includes(mention)
  );

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify(
      kept
        ? { browser: browserName, list: true, highlighted: true, open: true }
        : { browser: browserName, list: 'not kept by this homeserver' }
    )
  );
} finally {
  await browser.close();
}
