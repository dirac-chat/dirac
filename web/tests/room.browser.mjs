// Drives the room view of the real app against a real homeserver: reading a
// room, and writing in it. Like the `app` suite it needs a homeserver and
// accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';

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
/** How many messages the long room holds: more than one page of history. */
const HISTORY = 130;

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  // A room with some history from both sides, made before the app starts.
  const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat', topic: 'Anything' });
  await friend.join(talk);
  await friend.send(talk, 'morning');
  await me.send(talk, 'hello there');
  const question = await friend.send(talk, 'did the build finish?');

  // And a long one, to page through.
  const archive = await me.createRoom({ name: 'Archive', preset: 'public_chat' });
  for (let index = 1; index <= HISTORY; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await me.send(archive, `entry ${index}`);
  }

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const composer = page.locator('[data-editable-name="RoomInput"]');

  // Opening the room shows its history in order, under the room's name.
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Talk', { exact: true }).waitFor(PATIENCE);
  await message('did the build finish?').waitFor(PATIENCE);
  // The newest message is there first; the ones before it load right after.
  await message('morning').waitFor(PATIENCE);
  const shown = await timeline.locator('[data-item-id]').allInnerTexts();
  const order = ['morning', 'hello there', 'did the build finish?'].map((text) =>
    shown.findIndex((row) => row.includes(text))
  );
  assert.ok(
    order.every((index) => index >= 0),
    `history is missing: ${order}`
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b)
  );

  // A message from someone else arrives while the room is open.
  await friend.send(talk, 'still waiting on it');
  await message('still waiting on it').waitFor(PATIENCE);

  // A message written here is sent: it shows at once, and the other side
  // receives it.
  await composer.click();
  await page.keyboard.type('it finished a minute ago');
  await page.keyboard.press('Enter');
  await message('it finished a minute ago').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) => event.content?.body === 'it finished a minute ago' && event.sender === me.userId
    )
  );
  // The composer is empty again; only its placeholder shows.
  assert.ok(!(await composer.innerText()).includes('it finished'));

  // A reply names what it answers, here and on the wire.
  await message('did the build finish?').hover();
  await message('did the build finish?').getByRole('button', { name: 'Reply' }).click();
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
  await page.keyboard.type('yes, all green');
  await page.keyboard.press('Enter');
  const reply = message('yes, all green');
  await reply.waitFor(PATIENCE);
  await reply.locator(`[data-event-id="${question}"]`).getByText('did the build finish?').waitFor();
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) =>
        event.content?.body === 'yes, all green' &&
        event.content['m.relates_to']?.['m.in_reply_to']?.event_id === question
    )
  );

  // An edit replaces the text and marks the message as edited.
  const mine = message('it finished a minute ago');
  await mine.hover();
  await mine.getByRole('button', { name: 'Edit message' }).click();
  const editor = timeline.locator('[contenteditable="true"]');
  await editor.waitFor();
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('it finished two minutes ago');
  await page.keyboard.press('Enter');
  await message('it finished two minutes ago').getByText('(edited)').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) =>
        event.content?.['m.new_content']?.body === 'it finished two minutes ago' &&
        event.content['m.relates_to']?.rel_type === 'm.replace'
    )
  );

  // A reaction from someone else shows as a chip; pressing it adds ours.
  const cheered = (await friend.latest(talk, 20)).find(
    (event) => event.content?.body === 'yes, all green'
  ).event_id;
  await friend.sendEvent(talk, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: cheered, key: '🎉' },
  });
  const chip = reply.locator('[data-reaction-key="🎉"]');
  await chip.waitFor(PATIENCE);
  await chip.click();
  await reply.locator('[data-reaction-key="🎉"][aria-pressed="true"]').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk, 20)
    ).some((event) => event.type === 'm.reaction' && event.sender === me.userId)
  );

  // Deleting a message removes it for everyone.
  await composer.click();
  await page.keyboard.type('ignore this one');
  await page.keyboard.press('Enter');
  const doomed = message('ignore this one');
  await doomed.waitFor(PATIENCE);
  await eventually(async () =>
    (await friend.latest(talk)).some((event) => event.content?.body === 'ignore this one')
  );
  await doomed.hover();
  await doomed.getByRole('button', { name: 'Message options' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.locator('form').getByRole('button', { name: 'Delete', exact: true }).click();
  await doomed.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () =>
    (await friend.latest(talk, 20)).every((event) => event.content?.body !== 'ignore this one')
  );

  // A picture loads without the page ever holding the account's token.
  const picture = await friend.upload(png(64, [200, 80, 40]));
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.image',
    body: 'sunset.png',
    url: picture,
    info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
  });
  const image = timeline.locator('img[alt="sunset.png"]');
  await image.waitFor(PATIENCE);
  await eventually(() => image.evaluate((img) => img.complete && img.naturalWidth > 0));

  // Someone typing is announced, and the announcement goes away.
  await friend.setTyping(talk, true);
  await page.getByText('is typing...').waitFor(PATIENCE);
  await friend.setTyping(talk, false);
  await page.getByText('is typing...').waitFor({ state: 'detached', ...PATIENCE });

  // A long room opens at its newest message and pages back to its first.
  await page.locator(`[data-room-id="${archive}"]`).getByText('Archive', { exact: true }).click();
  await message(`entry ${HISTORY}`).first().waitFor(PATIENCE);
  assert.equal(
    await message('entry 1')
      .filter({ hasText: /entry 1$/ })
      .count(),
    0
  );
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      // Scrolling to the top loads more, until the room's first message and
      // the note that the conversation begins there are both shown.
      return (
        (await timeline.getByText('entry 1', { exact: true }).count()) > 0 &&
        (await timeline.getByText('This is the beginning of conversation.').count()) > 0
      );
    },
    { timeout: 90_000, every: 400 }
  );
  // Every entry is there once, in order.
  const entries = (await timeline.locator('[data-item-id]').allInnerTexts())
    .map((row) => /entry (\d+)/.exec(row)?.[1])
    .filter(Boolean)
    .map(Number);
  assert.deepEqual(
    entries,
    Array.from({ length: HISTORY }, (_, index) => index + 1)
  );

  // Coming back to the first room finds it as it was left.
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await message('yes, all green').waitFor(PATIENCE);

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
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  if (process.env.ROOM_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT });
  }
  console.log(
    JSON.stringify({ browser: browserName, read: true, write: true, media: true, paging: true })
  );
  await context.close();
} finally {
  await browser.close();
}
