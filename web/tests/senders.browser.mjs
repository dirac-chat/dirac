// Who wrote what, as the room view shows it, against a real homeserver: the
// sender's name in the color of their power level, the tag of that level
// next to it, and the pictures of the people who have read the room in the
// bar under the timeline. Like the `room` suite it needs a homeserver and
// accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };
const MOD_ICON = '⭐';
const ADMIN_ICON = '👑';
// The tags both rooms give their levels. Level 100 is red with a crown: in a
// room of version 12 the creator stands above it with the built-in blue
// "Founder" tag, in an older room the creator is an ordinary level 100.
const TAGS = {
  100: { name: 'Captain', color: '#ff0000', icon: { key: ADMIN_ICON } },
  50: { name: 'Deckhand', color: '#1fd81f', icon: { key: MOD_ICON } },
};

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const mod = await device(homeserver, accounts[1]);
  const member = await device(homeserver, accounts[2]);
  const late = await device(homeserver, accounts[3]);

  // Everyone but this account has a picture.
  await mod.setAvatar(await mod.upload(png(64, [30, 140, 220])));
  await member.setAvatar(await member.upload(png(64, [220, 160, 30])));
  await late.setAvatar(await late.upload(png(64, [120, 40, 160])));

  // A room where one of them moderates, and the moderators' level has a tag
  // with an icon. The homeservers create rooms of version 12 unless asked.
  const crew = await me.createRoom({ name: 'Crew', preset: 'public_chat', room_version: '12' });
  const elsewhere = await me.createRoom({ name: 'Elsewhere', preset: 'public_chat' });
  // And a room of version 11, where its creator is no more than an admin.
  const old = await me.createRoom({ name: 'Old Crew', preset: 'public_chat', room_version: '11' });
  await mod.join(crew);
  await member.join(crew);
  const levels = await me.get(`/rooms/${encodeURIComponent(crew)}/state/m.room.power_levels/`);
  await me.setState(crew, 'm.room.power_levels', '', {
    ...levels,
    users: { ...levels.users, [mod.userId]: 50 },
  });
  await me.setState(crew, 'in.cinny.room.power_level_tags', '', TAGS);
  await me.setState(old, 'in.cinny.room.power_level_tags', '', TAGS);
  await me.send(old, 'old habits');
  const chat = await me.createRoom({ is_direct: true, invite: [mod.userId] });
  await mod.join(chat);
  await me.setAccountData('m.direct', { [mod.userId]: [chat] });
  await mod.send(chat, 'see you there');
  const deck = await mod.send(crew, 'all hands on deck');
  await me.setState(crew, 'm.room.pinned_events', '', { pinned: [deck] });
  await member.send(crew, 'aye');
  // A mention of the member, who has a name: its pill shows the name, also
  // when the room's member list arrives after the message is drawn.
  await member.put(`/profile/${encodeURIComponent(member.userId)}/displayname`, {
    displayname: 'Bosun Reyes',
  });
  await mod.sendEvent(crew, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Bosun Reyes: the lines are ready',
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://matrix.to/#/${member.userId}">Bosun Reyes</a>: the lines are ready`,
    'm.mentions': { user_ids: [member.userId] },
  });
  const thanks = await me.send(crew, 'thanks, both');
  // Two of them have read it.
  await mod.readUpTo(crew, thanks);
  await member.readUpTo(crew, thanks);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const senderName = (text, userId) =>
    message(text).locator(`button[data-user-id="${userId}"]`).filter({ hasText: /./ });

  await page.locator(`[data-room-id="${crew}"]`).getByText('Crew', { exact: true }).click();
  await message('thanks, both').waitFor(PATIENCE);
  const pill = message('the lines are ready').locator(`[data-mention-id="${member.userId}"]`);
  await eventually(async () => (await pill.textContent()) === '@Bosun Reyes', PATIENCE).catch(
    async () => {
      throw new Error(`the mention pill reads ${await pill.textContent()}`);
    }
  );

  // The bar under the timeline shows the pictures of those who read the
  // newest message, loaded: none of them is a placeholder.
  const bar = page.getByRole('button', { name: 'Show users following the conversation' });
  const readerPictures = () =>
    bar.locator('[data-user-id]').evaluateAll((readers) =>
      readers.map((reader) => {
        const img = reader.querySelector('img[data-image-loaded="true"]');
        return {
          userId: reader.dataset.userId,
          loaded: !!img && img.complete && img.naturalWidth > 0,
        };
      })
    );
  const readersShown = async (least, among = []) => {
    let seen = [];
    await eventually(async () => {
      seen = await readerPictures();
      return (
        seen.length >= least &&
        seen.every((reader) => reader.loaded) &&
        among.every((userId) => seen.some((reader) => reader.userId === userId))
      );
    }, PATIENCE).catch(() => {
      throw new Error(`receipt pictures did not load: ${JSON.stringify(seen)}`);
    });
  };
  await bar.waitFor(PATIENCE);
  // Two of them read it, but Tuwunel's sliding sync passes on only the
  // newest receipt of a room, so one reader is all the suite can count on.
  await readersShown(1);

  // They still are after going to another room and coming back, once the
  // room's streams have closed and open again.
  await page
    .locator(`[data-room-id="${elsewhere}"]`)
    .getByText('Elsewhere', { exact: true })
    .click();
  await page.getByTestId('room-title').getByText('Elsewhere', { exact: true }).waitFor(PATIENCE);
  await page.waitForTimeout(4000);
  await page.locator(`[data-room-id="${crew}"]`).getByText('Crew', { exact: true }).click();
  await message('thanks, both').waitFor(PATIENCE);
  await readersShown(1);

  // Someone who joins while the room is open and reads straight away joins
  // the bar with their picture: their member entry arrives after the
  // receipt.
  await late.join(crew);
  const { chunk } = await late.get(`/rooms/${encodeURIComponent(crew)}/messages?dir=b&limit=1`);
  await late.readUpTo(crew, chunk[0].event_id);
  await readersShown(1, [late.userId]);

  // And after a reload. Every picture the suite checks loads before this
  // step: after a reload Playwright's Firefox leaves the page without its
  // service worker, and a picture not loaded yet would not load at all.
  await page.reload();
  await message('thanks, both').waitFor(PATIENCE);
  await readersShown(1, [late.userId]);

  // Names are colored by their power level: the moderator's in the green
  // the room gave the level, the creator's in the blue of the built-in
  // Founder tag (not the red of level 100), and the plain member's in the
  // color of the built-in Member tag, since the room gave level 0 no tag.
  const colorOf = (locator) => locator.evaluate((element) => element.style.color);
  const modColor = await eventually(
    async () => colorOf(senderName('all hands on deck', mod.userId)),
    PATIENCE
  );
  const memberColor = await eventually(
    async () => colorOf(senderName('aye', member.userId)),
    PATIENCE
  );
  const myColor = await eventually(
    async () => colorOf(senderName('thanks, both', me.userId)),
    PATIENCE
  );
  const rgb = (css) => (/rgb\((\d+), (\d+), (\d+)\)/.exec(css) ?? []).slice(1).map(Number);
  const [modRed, modGreen, modBlue] = rgb(modColor);
  assert.ok(modGreen > modRed && modGreen > modBlue, `the moderator's name is ${modColor}`);
  const [myRed, myGreen, myBlue] = rgb(myColor);
  assert.ok(myBlue > myRed && myBlue > myGreen, `the creator's name is ${myColor}`);
  assert.equal(await message('thanks, both').getByText(ADMIN_ICON, { exact: true }).count(), 0);
  assert.ok(rgb(memberColor).length === 3, `the member's name is ${memberColor}`);
  assert.notEqual(modColor, memberColor);
  assert.notEqual(myColor, memberColor);

  // The moderator's message carries the level's icon next to the name; the
  // member's has none.
  await message('all hands on deck').getByText(MOD_ICON, { exact: true }).waitFor(PATIENCE);
  assert.equal(await message('aye').getByText(MOD_ICON, { exact: true }).count(), 0);

  // The pinned messages show the moderator's name the same way.
  await page.getByRole('button', { name: 'Pinned messages' }).click();
  const pins = page.getByRole('complementary', { name: 'Pinned Messages' });
  const pinnedName = pins.locator(`[data-beside-row="${deck}"] [data-user-id="${mod.userId}"]`);
  await pinnedName.waitFor(PATIENCE);
  assert.equal(await eventually(async () => colorOf(pinnedName), PATIENCE), modColor);
  await pins.locator(`[data-beside-row="${deck}"]`).getByText(MOD_ICON, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await pins.waitFor({ state: 'hidden' });

  // The room's settings list its creator among the founders, apart from
  // the levels.
  const openPermissions = async () => {
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Room Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Permissions', exact: true }).click();
    await page.getByText('Power Levels', { exact: true }).waitFor(PATIENCE);
    await page.getByText('Captain', { exact: true }).first().waitFor(PATIENCE);
  };
  const closeSettings = async () => {
    await page.keyboard.press('Escape');
    await page.getByText('Power Levels', { exact: true }).waitFor({ state: 'hidden' });
  };
  await openPermissions();
  await page.getByText('Founders', { exact: true }).waitFor(PATIENCE);
  await closeSettings();

  // In a room of version 11 the creator is an admin like any other: the
  // name is in the red of level 100, with its crown.
  await page.locator(`[data-room-id="${old}"]`).getByText('Old Crew', { exact: true }).click();
  await message('old habits').waitFor(PATIENCE);
  await message('old habits').getByText(ADMIN_ICON, { exact: true }).waitFor(PATIENCE);
  const oldColor = await eventually(
    async () => colorOf(senderName('old habits', me.userId)),
    PATIENCE
  );
  const [oldRed, oldGreen, oldBlue] = rgb(oldColor);
  assert.ok(oldRed > oldGreen && oldRed > oldBlue, `the old room's creator's name is ${oldColor}`);
  // Nor do its settings make the creator a founder.
  await openPermissions();
  assert.equal(await page.getByText('Founders', { exact: true }).count(), 0);
  await closeSettings();

  // In a direct chat each name has a color of its own, from the user ID.
  await page.goto(`${base}/#/direct/`);
  await page.locator(`[data-room-id="${chat}"]`).click(PATIENCE);
  await message('see you there').waitFor(PATIENCE);
  assert.match(
    await eventually(async () => colorOf(senderName('see you there', mod.userId)), PATIENCE),
    /^var\(--mx-uc-\d\)$/
  );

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
  console.log(JSON.stringify({ browser: browserName, colors: true, tags: true, receipts: true }));
  await context.close();
} finally {
  await browser.close();
}
