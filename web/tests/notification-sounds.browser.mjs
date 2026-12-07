// Drives the app's notification sounds against a real homeserver: a sound
// plays for a message or an invitation that arrives while the app is open,
// once, and never for what was there before: not when the app starts or the
// page is reloaded with unread mentions and an invitation waiting, not when
// the connection comes back, not when the rail's account picture opens Home
// or its Notifications, and not when another account is opened. It needs
// what the `app` suite needs, and four accounts.
//
// The page's sounds are replaced by a recorder that counts what it is asked
// to play.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** How long the app is given to make a sound it should not make. */
const QUIET_MS = 8_000;

const errors = [];
const consoleLines = [];
/** Each case and the sounds it played. */
const cases = [];

const localpart = (userId) => userId.slice(1).split(':')[0];

/** Rooms where `friend` mentioned `who` before `who` signs in. */
const seedMentions = async (who, friend, count, label) => {
  const rooms = [];
  for (let index = 1; index <= count; index += 1) {
    const room = await friend.createRoom({
      name: `${label} ${index}`,
      preset: 'private_chat',
      invite: [who.userId],
    });
    await who.join(room);
    await friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body: `${localpart(who.userId)}: about ${label} ${index}`,
      format: 'org.matrix.custom.html',
      formatted_body: `<a href="https://matrix.to/#/${who.userId}">${localpart(
        who.userId
      )}</a>: about ${label} ${index}`,
      'm.mentions': { user_ids: [who.userId] },
    });
    rooms.push(room);
  }
  return rooms;
};

const run = async (context, page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const second = await device(homeserver, accounts[2]);
  const third = await device(homeserver, accounts[3]);

  // Unread mentions in many rooms (more than a first sync brings at once),
  // a space with some of them, a direct chat and an invitation, all from
  // before the app starts. The other two accounts have unread mentions too.
  const rooms = await seedMentions(me, friend, 24, 'Harbor');
  const space = await me.createRoom({
    name: 'Fleet',
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
  });
  for (const room of rooms.slice(0, 3)) {
    await me.setState(space, 'm.space.child', room, { via: [me.server] });
  }
  const chat = await friend.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  await me.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  await friend.send(chat, 'are you there?');
  await friend.createRoom({ name: 'Waiting room', preset: 'private_chat', invite: [me.userId] });
  await seedMentions(second, friend, 4, 'Dock');
  await seedMentions(third, friend, 4, 'Pier');

  const sounds = () => page.evaluate(() => window.testSounds.slice());
  let counted = 0;
  /** Records what played since the last case, waiting `quiet` first. */
  const endCase = async (name, quiet = QUIET_MS) => {
    await page.waitForTimeout(quiet);
    const all = await sounds();
    cases.push({ name, sounds: all.slice(counted) });
    counted = all.length;
  };
  const startPage = async () => {
    counted = 0;
  };

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${rooms[rooms.length - 1]}"]`).waitFor(PATIENCE);
  // The verification prompt of a new sign-in is left for later.
  const later = page.getByRole('button', { name: 'Continue for now' });
  if (await later.isVisible().catch(() => false)) await later.click();
  await endCase('sign-in with unread mentions and an invitation', 15_000);

  const portrait = page.locator(
    '[data-testid="account-group"][data-active="true"] [data-testid="home-tab"]'
  );
  const portraitClicks = async (from) => {
    for (let click = 0; click < 4; click += 1) {
      await portrait.click();
      await page.waitForTimeout(1_000);
    }
    await endCase(`the account picture, clicked from ${from}`);
  };
  await page.locator(`[data-room-id="${rooms[5]}"]`).first().click();
  await page.getByTestId('timeline').waitFor(PATIENCE);
  await portraitClicks('a room');
  await page.locator(`button[data-id="${space}"]`).click(PATIENCE);
  await page.waitForTimeout(1_000);
  await portraitClicks('a space');
  await page.getByTestId('home-notifications').click(PATIENCE);
  await page.getByTestId('inbox-notifications').waitFor(PATIENCE);
  await portraitClicks('Notifications');
  await page.getByTestId('home-invites').click(PATIENCE);
  await portraitClicks('Invites');

  await page.reload();
  await startPage();
  await page.locator(`[data-room-id="${rooms[rooms.length - 1]}"]`).waitFor(PATIENCE);
  await endCase('a reload', 15_000);

  await context.setOffline(true);
  await page.waitForTimeout(20_000);
  await context.setOffline(false);
  await endCase('the connection coming back', 15_000);

  // A message that arrives now is announced, once.
  await page.locator(`[data-room-id="${rooms[10]}"]`).first().click();
  await page.getByTestId('timeline').waitFor(PATIENCE);
  await friend.sendEvent(rooms[7], 'm.room.message', {
    msgtype: 'm.text',
    body: `${localpart(me.userId)}: one more thing`,
    'm.mentions': { user_ids: [me.userId] },
  });
  await eventually(async () => (await sounds()).length > counted, PATIENCE);
  await endCase('a new mention', 5_000);
  await portraitClicks('a room, after the new mention');

  // Two more accounts, and switches between the three.
  for (const account of [accounts[2], accounts[3]]) {
    await page.getByTestId('add-account-tab').click(PATIENCE);
    const dialog = page.getByTestId('add-account');
    await dialog.locator('input[name="usernameInput"]').fill(account.user);
    await dialog.locator('input[name="passwordInput"]').fill(account.password);
    await dialog.getByRole('button', { name: 'Login', exact: true }).click();
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    await page.waitForFunction(
      (name) => document.documentElement.dataset.account?.startsWith(`@${name}:`),
      account.user,
      PATIENCE
    );
  }
  await endCase('two more accounts signed in', 15_000);
  const otherHome = (userId) =>
    page.locator(
      `[data-testid="account-group"][data-account="${userId}"] [data-testid="account-home"]`
    );
  for (const userId of [me.userId, second.userId, me.userId, third.userId]) {
    await otherHome(userId).click(PATIENCE);
    await page.waitForFunction(
      (id) => document.documentElement.dataset.account === id,
      userId,
      PATIENCE
    );
    await portraitClicks(`another account opened (${localpart(userId)})`);
  }

  const report = cases.map(({ name, sounds: played }) => `${played.length}  ${name}`).join('\n');
  console.log(`SOUNDS\n${report}`);
  const expected = (name) => (name === 'a new mention' ? 1 : 0);
  cases.forEach(({ name, sounds: played }) => {
    assert.equal(played.length, expected(name), `${name}: ${JSON.stringify(played)}\n${report}`);
  });
  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
  await context.addInitScript(() => {
    window.testSounds = [];
    HTMLMediaElement.prototype.play = function play() {
      const source = this.currentSrc || this.querySelector('source')?.src || '';
      window.testSounds.push(`${source.split('/').pop()} at ${window.location.hash}`);
      return Promise.resolve();
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1200)].join(': '));
    console.error(['CASES', JSON.stringify(cases)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines.map((line) => line.slice(0, 300))].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, sounds: cases.length }));
} finally {
  await browser.close();
}
