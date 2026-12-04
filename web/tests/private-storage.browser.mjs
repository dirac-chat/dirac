// Playwright's ephemeral WebKit context refuses the private file system.
import assert from 'node:assert/strict';
import { webkit } from 'playwright-core';
import { device, eventually, say } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account) throw new Error('This suite needs a homeserver and test account');

const browser = await webkit.launch();
const patience = { timeout: 45_000 };
try {
  const context = await browser.newContext();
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
  const outside = await device(homeserver, account);
  const title = `Private storage ${Date.now()}`;
  const room = await outside.createRoom({ name: title, preset: 'private_chat' });
  const page = await context.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await assert.rejects(page.evaluate(() => navigator.storage.getDirectory()));

  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  // WebKit does not report SharedWorker fetches as page responses.
  // Opening the room below proves this account reached a ready session.
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const openRoom = async () => {
    await page
      .locator(`[data-room-id="${room}"]:not([data-testid])`)
      .getByText(title)
      .click(patience);
    await page.getByTestId('room-title').getByText(title).waitFor(patience);
  };
  await openRoom();
  const body = `Sent without a search index ${Date.now()}`;
  await say(page, body);
  await eventually(
    async () => (await outside.latest(room)).some((event) => event.content.body === body),
    patience
  );

  await page.reload();
  await openRoom();
  await page.getByTestId('search-tab').click();
  await page.getByRole('tab', { name: 'Encrypted Channels', exact: true }).click();
  await page
    .getByText(
      /Encrypted search is unavailable in this window because Dirac cannot access the private storage/
    )
    .waitFor(patience);
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Logout', exact: true }).click();
  await page
    .getByTestId('logout-dialog')
    .getByRole('button', { name: 'Logout', exact: true })
    .click();
  await page.waitForURL(/#\/login\//, patience);
  console.log(
    'Ephemeral WebKit signed in, opened a room, sent a message, reloaded, reported search unavailable, and signed out.'
  );
} finally {
  await browser.close();
}
