// Drives the notifications of the real app against a real homeserver: a
// direct message is announced with a sound, a room that is on screen stays
// quiet, an ordinary room announces messages and polls that name the user,
// an invitation is announced, a message written before an invitation was
// accepted is not announced after it, two tabs announce an event once, and
// the tab's icon follows the unread state. It needs what the `app` suite
// needs, and three accounts.
//
// The browser's notifications and sounds are replaced by recorders, so the
// suite sees what the app asks for without a notification service.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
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

/** What a page asked the browser to show and to play. */
const recorded = (page) =>
  page.evaluate(() => ({
    notifications: window.testNotifications.map(({ title, body, tag }) => ({ title, body, tag })),
    sounds: window.testSounds.slice(),
  }));

const run = async (context, page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);
  const localpart = (userId) => userId.slice(1).split(':')[0];

  // A direct chat, and an ordinary room with three people in it.
  const chat = await friend.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  await me.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  const lounge = await friend.createRoom({
    name: 'Lounge',
    preset: 'private_chat',
    invite: [me.userId, stranger.userId],
  });
  await me.join(lounge);
  await stranger.join(lounge);
  await friend.send(lounge, 'before anyone looked');

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);

  // What was there before the app came up is not announced.
  await page.waitForTimeout(2000);
  assert.deepEqual((await recorded(page)).notifications, []);

  // A direct message is announced: the chat, who wrote, and a sound. What
  // was written stays out of the notification.
  const hello = await friend.send(chat, 'are you there?');
  const first = await eventually(async () => {
    const { notifications } = await recorded(page);
    return notifications.find((notification) => notification.tag === hello);
  }, PATIENCE);
  assert.match(first.body, new RegExp(`^New inbox notification from .*${localpart(friend.userId)}`));
  assert.ok(!JSON.stringify(first).includes('are you there'));
  await eventually(async () =>
    (await recorded(page)).sounds.some((src) => /notification/.test(src))
  );

  // The tab's icon says that something waits.
  const icon = () => page.evaluate(() => document.querySelector('#favicon').dataset.state ?? '');
  await eventually(async () => /unread|highlight/.test(await icon()), PATIENCE);

  // With the chat on screen, the next message is not announced.
  await page.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await page.getByTestId('timeline').getByText('are you there?').waitFor(PATIENCE);
  const quiet = await friend.send(chat, 'ah, there you are');
  await page.getByTestId('timeline').getByText('ah, there you are').waitFor(PATIENCE);
  await page.waitForTimeout(1500);
  assert.equal(
    (await recorded(page)).notifications.filter((notification) => notification.tag === quiet)
      .length,
    0
  );

  // An ordinary room only marks itself unread for a plain message, and
  // announces one that names the user.
  const plain = await stranger.send(lounge, 'nothing to see');
  const naming = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'you should see this',
    'm.mentions': { user_ids: [me.userId] },
  });
  const mention = await eventually(async () => {
    const { notifications } = await recorded(page);
    return notifications.find((notification) => notification.tag === naming);
  }, PATIENCE);
  assert.equal(mention.title, 'Lounge');
  assert.match(
    mention.body,
    new RegExp(`^New inbox notification from .*${localpart(stranger.userId)}`)
  );
  // And the icon now says that something names the user.
  await eventually(async () => /highlight/.test(await icon()), PATIENCE);
  assert.equal(
    (await recorded(page)).notifications.filter((notification) => notification.tag === plain)
      .length,
    0
  );

  // A poll that names the user gets the same generic Inbox notification.
  const question = 'Which finish?';
  const poll = await stranger.sendEvent(lounge, 'org.matrix.msc3381.poll.start', {
    'org.matrix.msc1767.text': question,
    'org.matrix.msc3381.poll.start': {
      question: { 'org.matrix.msc1767.text': question },
      kind: 'org.matrix.msc3381.poll.disclosed',
      max_selections: 1,
      answers: [
        { id: 'one', 'org.matrix.msc1767.text': 'Wax' },
        { id: 'two', 'org.matrix.msc1767.text': 'Oil' },
      ],
    },
    'm.mentions': { user_ids: [me.userId] },
  });
  const pollNotification = await eventually(async () => {
    const { notifications } = await recorded(page);
    return notifications.find((notification) => notification.tag === poll);
  }, PATIENCE);
  assert.equal(pollNotification.title, 'Lounge');
  assert.match(
    pollNotification.body,
    new RegExp(`^New inbox notification from .*${localpart(stranger.userId)}`)
  );

  // An invitation is announced, with its own wording and sound.
  const invitation = await stranger.createRoom({ name: 'Backroom', preset: 'private_chat' });
  await stranger.invite(invitation, me.userId);
  await eventually(async () => {
    const { notifications, sounds } = await recorded(page);
    return (
      notifications.some(
        ({ title, body }) => title === 'Invitation' && body === 'You have 1 new invitation request.'
      ) &&
      sounds.some((src) => /invite/.test(src))
    );
  }, PATIENCE);

  // A direct message written while the account was only invited is history
  // once the invitation is accepted: it is not announced, also when the app
  // is not in front and the chat opens. One written after the join is
  // announced, once.
  const doorstep = await friend.createRoom({
    name: 'Doorstep',
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  const knock = await friend.send(doorstep, 'anyone home?');
  await page.goto(`${base}/#/home/${encodeURIComponent(doorstep)}/`);
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  await page
    .getByTestId('room-card')
    .getByRole('button', { name: 'Join', exact: true })
    .click(PATIENCE);
  await page.getByTestId('timeline').getByText('anyone home?').waitFor(PATIENCE);
  const announced = async (eventId) =>
    (await recorded(page)).notifications.filter((notification) => notification.tag === eventId)
      .length;
  await page.waitForTimeout(5000);
  assert.equal(await announced(knock), 0);
  const welcome = await friend.send(doorstep, 'come in');
  await eventually(async () => (await announced(welcome)) > 0, PATIENCE);
  await page.waitForTimeout(3000);
  assert.equal(await announced(welcome), 1);
  assert.equal(await announced(knock), 0);
  // The window comes back to the front: the chat on screen is read, and
  // the account is left as the step found it.
  await page.evaluate(() => {
    delete document.hasFocus;
    document.dispatchEvent(new FocusEvent('focusin'));
  });
  await page.waitForTimeout(3000);
  await page.goto(`${base}/#/home/`);

  // In two tabs, an event is still announced once.
  const second = await context.newPage();
  await second.goto(`${base}/#/home/`);
  await second.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);
  const again = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'and this',
    'm.mentions': { user_ids: [me.userId] },
  });
  const announcements = async () => {
    const both = await Promise.all([recorded(page), recorded(second)]);
    return both.flatMap(({ notifications }) =>
      notifications.filter((notification) => notification.tag === again)
    ).length;
  };
  await eventually(async () => (await announcements()) > 0, PATIENCE);
  // Long enough for the slower tab to have asked, and to have been refused.
  await page.waitForTimeout(3000);
  assert.equal(await announcements(), 1);
  await second.close();

  // Reading everything clears the tab's icon.
  await page.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await page.getByTestId('timeline').getByText('ah, there you are').waitFor(PATIENCE);
  await page.goto(`${base}/#/home/${encodeURIComponent(lounge)}/`);
  await page.getByTestId('timeline').getByText('and this').waitFor(PATIENCE);
  await eventually(async () => !/unread|highlight/.test(await icon()), PATIENCE);

  // The settings have the notification page back, with its levels.
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await page.getByText('Desktop Notifications', { exact: true }).waitFor(PATIENCE);
  await page.getByText('Special Messages', { exact: true }).waitFor(PATIENCE);

  assert.deepEqual(errors, []);
};

try {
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
  await context.addInitScript(() => {
    window.testNotifications = [];
    window.testSounds = [];
    class RecordedNotification {
      static permission = 'granted';

      static requestPermission = async () => 'granted';

      constructor(title, options) {
        window.testNotifications.push({ title, ...options });
      }

      close() {
        this.closed = true;
      }
    }
    window.Notification = /** @type {any} */ (RecordedNotification);
    HTMLMediaElement.prototype.play = function play() {
      window.testSounds.push(this.currentSrc || this.querySelector('source')?.src || '');
      return Promise.resolve();
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const state = await recorded(page).catch(() => undefined);
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1200)].join(': '));
    console.error(['RECORDED', JSON.stringify(state)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines.map((line) => line.slice(0, 300))].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      messages: true,
      poll: true,
      invites: true,
      tabs: true,
      icon: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
