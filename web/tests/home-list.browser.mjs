// Home's list in the real app, against a real homeserver: long People and
// Rooms sections scrolled end to end with a row wherever a row belongs, the
// menu marking the direct chats read apart from the rooms, a focused row that
// moves to another section taking its focus along instead of handing it to
// the next room, the Invites entry with no invites, and a renamed room, a
// chat with new activity and a changed alias taking effect at once. It needs
// what the `app` suite needs; see the README.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');
const errors = [];
const PEOPLE = 60;
const ROOMS = 80;

try {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const pad = (n) => String(n).padStart(3, '0');
  const pals = [];
  // eslint-disable-next-line no-restricted-syntax
  for (let i = 1; i <= PEOPLE; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    pals.push(await me.createRoom({ name: `List Pal ${pad(i)}`, preset: 'private_chat' }));
  }
  const listRooms = [];
  // eslint-disable-next-line no-restricted-syntax
  for (let i = 1; i <= ROOMS; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    listRooms.push(await me.createRoom({ name: `List Room ${pad(i)}`, preset: 'private_chat' }));
  }
  const unreadChat = await me.createRoom({
    name: 'List Unread Chat',
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [friend.userId],
  });
  const unreadRoom = await me.createRoom({ name: 'List Unread Room', preset: 'public_chat' });
  await friend.join(unreadChat);
  await friend.join(unreadRoom);
  // Two rooms that sort first among the rooms, for the focus step.
  const first = await me.createRoom({ name: 'Aaaa Focus One', preset: 'private_chat' });
  const second = await me.createRoom({ name: 'Aaaa Focus Two', preset: 'private_chat' });
  const pal = `@list-pal:${me.server}`;
  const direct = (await me.getAccountData('m.direct').catch(() => null)) ?? {};
  await me.setAccountData('m.direct', {
    ...direct,
    [pal]: pals,
    [friend.userId]: [...(direct[friend.userId] ?? []), unreadChat],
  });
  await friend.send(unreadChat, 'unread in the chat');
  await friend.send(unreadRoom, 'unread in the room');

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
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const list = page.getByTestId('home-room-list');
  const row = (roomId) => list.locator(`[data-room-id="${roomId}"]`);
  // Only the rows near the list's window are there: scroll until one is.
  const reveal = async (roomId) => {
    await eventually(
      () =>
        list.evaluate((content, id) => {
          const scroll = /** @type {HTMLElement} */ (content.parentElement);
          const found = content.querySelector(`[data-room-id="${id}"]`);
          if (found) {
            found.scrollIntoView({ block: 'center' });
            return true;
          }
          scroll.scrollTop =
            scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight
              ? 0
              : scroll.scrollTop + scroll.clientHeight / 2;
          return false;
        }, roomId),
      { ...PATIENCE, every: 100 }
    );
    await row(roomId).waitFor(PATIENCE);
  };
  await list.getByText('People', { exact: true }).waitFor(PATIENCE);
  await reveal(pals[0]);
  await reveal(first);

  // The whole list, top to bottom: at each step the middle of the list's
  // window holds a row or a section's header, never an empty gap.
  const gaps = await list.evaluate(async (content, SPACING) => {
    const scroll = /** @type {HTMLElement} */ (content.parentElement);
    const frames = (n) =>
      new Promise((resolve) => {
        const step = (left) =>
          left === 0 ? resolve(undefined) : requestAnimationFrame(() => step(left - 1));
        step(n);
      });
    const found = [];
    for (let top = 0; top <= scroll.scrollHeight; top += 150) {
      scroll.scrollTop = top;
      // eslint-disable-next-line no-await-in-loop
      await frames(6);
      const box = scroll.getBoundingClientRect();
      const filled = (at) =>
        document
          .elementFromPoint(box.left + box.width / 2, box.top + at)
          ?.closest('[data-room-id], header, a, button, [data-category-id]');
      [0.3, 0.5, 0.7].forEach((share) => {
        const at = box.height * share;
        // The space between two sections is meant to be there: less than half
        // a row, so that a missing row still counts.
        const between = filled(at - SPACING) && filled(at + SPACING);
        if (!filled(at) && !between && scroll.scrollTop + at < content.scrollHeight - 200) {
          found.push(Math.round(scroll.scrollTop + at));
        }
      });
    }
    scroll.scrollTop = 0;
    return found;
  }, 16);
  assert.deepEqual(gaps, [], `empty places in the list, from its top in px: ${gaps}`);

  // The Invites entry is there with no invites.
  await list.getByRole('link', { name: /^Invites/ }).waitFor(PATIENCE);

  // Marking the people read leaves the rooms unread.
  await reveal(unreadRoom);
  await row(unreadRoom).and(page.locator('[data-highlight="true"]')).waitFor(PATIENCE);
  await reveal(unreadChat);
  await row(unreadChat).and(page.locator('[data-highlight="true"]')).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Home options' }).click();
  await page.getByRole('button', { name: 'Mark Direct Chats as Read' }).click();
  await row(unreadChat).and(page.locator('[data-highlight="false"]')).waitFor(PATIENCE);
  await page.waitForTimeout(2000);
  await reveal(unreadRoom);
  assert.equal(await row(unreadRoom).getAttribute('data-highlight'), 'true');
  await page.getByRole('button', { name: 'Home options' }).click();
  await page.getByRole('button', { name: 'Mark Rooms as Read' }).click();
  await row(unreadRoom).and(page.locator('[data-highlight="false"]')).waitFor(PATIENCE);

  // A focused room that becomes a direct chat moves to People; the room that
  // takes its place in Rooms does not get its focus, and Enter opens nothing.
  await reveal(first);
  const firstLink = row(first).locator('a').first();
  await firstLink.focus();
  assert.ok(await firstLink.evaluate((element) => element === document.activeElement));
  const now = (await me.getAccountData('m.direct').catch(() => null)) ?? {};
  await me.setAccountData('m.direct', { ...now, [pal]: [...(now[pal] ?? []), first] });
  // It leaves Rooms (in People it sorts by activity, far down a long list).
  await eventually(
    async () =>
      (await page
        .locator('[data-category-id="home|room"]')
        .locator('xpath=ancestor::header/following-sibling::div[1]')
        .locator(`[data-room-id="${first}"]`)
        .count()) === 0,
    PATIENCE
  );
  const focused = await page.evaluate(
    () => document.activeElement?.closest('[data-room-id]')?.getAttribute('data-room-id') ?? null
  );
  assert.notEqual(focused, second, 'the focus moved to the next room');
  const before = page.url();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  assert.ok(!page.url().includes(encodeURIComponent(second)), `Enter opened ${page.url()}`);
  assert.ok(page.url() === before || page.url().includes(encodeURIComponent(first)), page.url());

  // The rows of a section, in the order they are drawn.
  const sectionOrder = (categoryId) =>
    page
      .locator(`[data-category-id="${categoryId}"]`)
      .locator('xpath=ancestor::header/following-sibling::div[1]')
      .evaluate((listElement) =>
        [...listElement.querySelectorAll('[data-room-id]')]
          .map((element) => ({
            id: element.getAttribute('data-room-id'),
            top: element.getBoundingClientRect().top,
          }))
          .sort((a, b) => a.top - b.top)
          .map(({ id }) => id)
      );
  // Its header at the top: only the rows near the list's window are drawn.
  const scrollToSection = (categoryId) =>
    page
      .locator(`[data-category-id="${categoryId}"]`)
      .evaluate((header) => header.scrollIntoView({ block: 'start' }));

  // A room renamed on another device takes its new place in Rooms.
  const renamed = listRooms[ROOMS - 1];
  await me.setState(renamed, 'm.room.name', '', { name: 'Aaaa Aardvark' });
  await scrollToSection('home|room');
  await eventually(async () => (await sectionOrder('home|room'))[0] === renamed, PATIENCE).catch(
    async () => {
      throw new Error(`the renamed room stayed in its place: ${await sectionOrder('home|room')}`);
    }
  );

  // A chat with new activity moves to the top of People.
  const quiet = pals[0];
  await me.send(quiet, 'back again');
  await scrollToSection('direct|direct');
  await eventually(async () => (await sectionOrder('direct|direct'))[0] === quiet, PATIENCE).catch(
    async () => {
      throw new Error(`the active chat did not move up: ${await sectionOrder('direct|direct')}`);
    }
  );

  // A room's link follows its alias as it changes.
  const aliasRoom = listRooms[0];
  const stamp = Date.now().toString(36);
  const aliases = [`#list-cove-${stamp}:${me.server}`, `#list-bay-${stamp}:${me.server}`];
  // eslint-disable-next-line no-restricted-syntax
  for (const alias of aliases) {
    // eslint-disable-next-line no-await-in-loop
    await me.put(`/directory/room/${encodeURIComponent(alias)}`, { room_id: aliasRoom });
  }
  const href = async () =>
    decodeURIComponent((await row(aliasRoom).locator('a').first().getAttribute('href')) ?? '');
  // eslint-disable-next-line no-restricted-syntax
  for (const alias of aliases) {
    // eslint-disable-next-line no-await-in-loop
    await me.setState(aliasRoom, 'm.room.canonical_alias', '', { alias });
    // eslint-disable-next-line no-await-in-loop
    await reveal(aliasRoom);
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => (await href()).includes(alias), PATIENCE).catch(async () => {
      throw new Error(`the link stayed ${await href()}, not ${alias}`);
    });
  }

  // A section closed in the old Direct Messages list alone does not start
  // Home's merged section closed: the rooms pinned in Home stay in sight.
  const pinned = listRooms[1];
  const pins = (await me.getAccountData('chat.dirac.pinned_rooms').catch(() => null)) ?? {};
  await me.setAccountData('chat.dirac.pinned_rooms', {
    ...pins,
    room_ids: [...(pins.room_ids ?? []), pinned],
  });
  const pinnedSection = page
    .locator('[data-category-id="home|pinned"]')
    .locator('xpath=ancestor::header/parent::*');
  await pinnedSection.locator(`[data-room-id="${pinned}"]`).waitFor(PATIENCE);
  // As a build from before the merge left the list: Direct's Pinned closed.
  await page.evaluate((userId) => {
    localStorage.setItem(`closedNavCategories${userId}`, JSON.stringify(['direct|pinned']));
    localStorage.removeItem(`closedNavCategoriesMerged${userId}`);
  }, me.userId);
  await page.reload();
  await list.getByText('People', { exact: true }).waitFor(PATIENCE);
  await page.locator('[data-category-id="home|pinned"]').waitFor(PATIENCE);
  await pinnedSection
    .locator(`[data-room-id="${pinned}"]`)
    .waitFor({ timeout: 10_000 })
    .catch(() => {
      throw new Error("Direct's old closed Pinned section hid Home's pinned room");
    });

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      oldCollapse: true,
      people: PEOPLE,
      rooms: ROOMS,
      gaps: 0,
      markRead: true,
      focus: true,
      renamed: true,
      activity: true,
      alias: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
