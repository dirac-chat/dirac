// Drives what the room view does with unread messages that begin further
// back than what it has loaded, in the real app against a real homeserver:
// the way to where reading stopped, and marking the room as read without
// going there. It needs what the `app` suite needs; see the README.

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
const OLD = 20;
const NEW = 90;
// Each message has a first line of its own to look for, and enough lines to
// take up room: a room loads more by itself while what it shows is short.
const oldLine = (index) => `old-${String(index).padStart(3, '0')}`;
const newLine = (index) => `new-${String(index).padStart(3, '0')}`;
const FILLER = ['and a line', 'and another', 'and one more'];

const errors = [];
const consoleLines = [];
let page;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  // Two rooms the account read up to a point, with far more written since
  // than a room loads when it opens.
  await me.setAccountData('m.direct', {});
  const fill = async (name) => {
    const roomId = await me.createRoom({ name, preset: 'public_chat' });
    await friend.join(roomId);
    let readUpTo;
    for (let index = 1; index <= OLD; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      readUpTo = await friend.send(roomId, [oldLine(index), ...FILLER].join('\n'));
    }
    await me.post(`/rooms/${encodeURIComponent(roomId)}/read_markers`, {
      'm.fully_read': readUpTo,
      'm.read': readUpTo,
    });
    let latest;
    for (let index = 1; index <= NEW; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      latest = await friend.send(roomId, [newLine(index), ...FILLER].join('\n'));
    }
    return { roomId, readUpTo, latest };
  };
  const harbor = await fill('Harbor');
  const quay = await fill('Quay');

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

  const timeline = page.getByTestId('timeline');
  const open = async (room, name) => {
    await page
      .locator(`[data-room-id="${room.roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
    await timeline
      .locator('[data-item-id]')
      .filter({ hasText: newLine(NEW) })
      .first()
      .waitFor(PATIENCE);
  };
  const onScreen = (text) =>
    eventually(
      () =>
        timeline.evaluate((scroll, wanted) => {
          const view = scroll.getBoundingClientRect();
          return Array.from(scroll.querySelectorAll('[data-item-id]')).some((row) => {
            const box = row.getBoundingClientRect();
            return (
              row.innerText.split('\n').includes(wanted) &&
              box.bottom > view.top &&
              box.top < view.bottom
            );
          });
        }, text),
      PATIENCE
    );
  const fullyRead = async (room) =>
    (
      await me
        .get(
          `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
            room.roomId
          )}/account_data/m.fully_read`
        )
        .catch(() => undefined)
    )?.event_id;
  const jump = page.getByText('Jump to Unread', { exact: true });
  const markRead = page.getByText('Mark as Read', { exact: true });

  // The room opens at its newest message. Where reading stopped is not
  // among what is loaded, and the room says how to get there.
  await open(harbor, 'Harbor');
  await jump.waitFor(PATIENCE);
  await markRead.waitFor(PATIENCE);
  // Being looked at does not make it read while that is on offer.
  await page.waitForTimeout(2000);
  assert.equal(await fullyRead(harbor), harbor.readUpTo);

  // The jump shows the last message that was read, and the first new one.
  await jump.click();
  await onScreen(oldLine(OLD));
  await timeline
    .locator('[data-item-id]')
    .filter({ hasText: newLine(1) })
    .first()
    .waitFor(PATIENCE);
  assert.equal(await jump.count(), 0);

  // Back at the newest message the offer is not made again, and the room
  // becomes read.
  await page.getByText('Jump to Latest').click();
  await onScreen(newLine(NEW));
  await eventually(async () => (await fullyRead(harbor)) === harbor.latest, PATIENCE);
  assert.equal(await jump.count(), 0);

  // The other room is marked as read from where it stands.
  await open(quay, 'Quay');
  await markRead.click(PATIENCE);
  await jump.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await fullyRead(quay)) === quay.latest, PATIENCE);
  await onScreen(newLine(NEW));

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
  console.log(JSON.stringify({ browser: browserName, jump: true, markRead: true }));
} finally {
  await browser.close();
}
