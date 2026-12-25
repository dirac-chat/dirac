// Drives what the app does about people and rooms beyond the member list:
// the notice of a room that was replaced, with the text its upgrade left;
// turning a room into a direct chat with the right person; being kicked and
// banned while looking at a room; upgrading a room through its settings; the
// banner of a profile, someone else's and one's own; and blocking a user, whose
// messages then leave the open room. It needs what the `app` suite needs, and
// three accounts, on a homeserver that keeps more of a profile than name and
// picture.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { drawnPicture } from './support/drawnPicture.mjs';
import { device, eventually, png, say } from './support/homeserver.mjs';
import { closeSettings, openRoomSettings } from './support/openSettings.mjs';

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
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// A tombstone text longer than the bar, ending in one word too long for a line.
const MOVED = `${'We moved next door, where there is more room for everyone. '.repeat(
  8
)}${'x'.repeat(400)}`;

/** The banner's name in a profile (MSC4427): to be, and until it is accepted. */
const ACCEPTED = 'm.banner_url';
const UNSTABLE = 'chat.commet.profile_banner';

const errors = [];
const consoleLines = [];
/** What the homeserver did with the report of a user: `taken` or `unsupported`. */
let userReport;

const run = async (page, restore) => {
  const me = await device(homeserver, accounts[0]);
  // The suite rewrites the account's direct chats; other suites' stay theirs.
  const directBefore = await me.getAccountData('m.direct').catch(() => null);
  restore.push(() => me.setAccountData('m.direct', directBefore ?? {}));
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);

  // A room that was replaced, with the text its upgrade left behind.
  const oldHall = await me.createRoom({ name: 'Old hall', preset: 'private_chat' });
  const newHall = await me.createRoom({ name: 'New hall', preset: 'private_chat' });
  await me.send(oldHall, 'last words in the old hall');
  await me.setState(oldHall, 'm.room.tombstone', '', {
    body: MOVED,
    replacement_room: newHall,
  });

  // A room the friend joined before the stranger, which this account's list
  // of direct chats wrongly has as one with the stranger.
  const parlor = await me.createRoom({
    name: 'Parlor',
    preset: 'private_chat',
    invite: [friend.userId, stranger.userId],
  });
  await friend.join(parlor);
  await pause(1500);
  await stranger.join(parlor);
  // Beside it, chats the command must leave as they are: one with someone
  // else, and an empty list another client left behind.
  const elsewhere = `@elsewhere:${friend.server}`;
  const ghost = `@ghost:${friend.server}`;
  const farAway = `!far-away:${friend.server}`;
  await me.setAccountData('m.direct', {
    [stranger.userId]: [parlor],
    [elsewhere]: [farAway],
    [ghost]: [],
  });

  // Two rooms the friend runs, where this account is kicked and banned while
  // looking at them.
  const porch = await friend.createRoom({
    name: 'Porch',
    preset: 'private_chat',
    invite: [me.userId],
  });
  const gate = await friend.createRoom({
    name: 'Gate',
    preset: 'private_chat',
    invite: [me.userId],
  });
  const bench = await friend.createRoom({
    name: 'Bench',
    preset: 'private_chat',
    invite: [me.userId],
  });
  await me.join(porch);
  await me.join(gate);
  await me.join(bench);
  await friend.send(bench, 'wet paint');
  await friend.send(porch, 'mind the steps');
  await friend.send(gate, 'gate closes at nine');

  // A room this account upgrades through its settings.
  const shed = await me.createRoom({ name: 'Shed', preset: 'private_chat' });
  await me.send(shed, 'tools go here');

  // A room where the friend has something to say.
  const yard = await me.createRoom({
    name: 'Yard',
    preset: 'private_chat',
    invite: [friend.userId],
  });
  await friend.join(yard);
  await me.send(yard, 'the garden is quiet');
  await friend.send(yard, 'noise from over the fence');
  // The friend's app writes their banner under the accepted name alone.
  const profileOf = (person) => `/profile/${encodeURIComponent(person.userId)}`;
  const friendsBanner = await friend.upload(png(300, [200, 40, 40]));
  await friend.put(`${profileOf(friend)}/${ACCEPTED}`, { [ACCEPTED]: friendsBanner });

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const timeline = page.getByTestId('timeline');

  // The replaced room says so in the upgrade's own words, and leads on.
  await page.locator(`[data-room-id="${oldHall}"]`).getByText('Old hall').click(PATIENCE);
  await timeline.getByText('last words in the old hall').waitFor(PATIENCE);
  const tombstoneBar = page.getByTestId('room-tombstone');
  const moved = tombstoneBar.getByText(MOVED, { exact: true });
  await moved.waitFor(PATIENCE);
  // Wrapped, cut after three lines, and whole when pointed at.
  assert.equal(await moved.getAttribute('title'), MOVED);
  const shape = await moved.evaluate((element) => ({
    clamp: getComputedStyle(element).webkitLineClamp,
    cut: element.scrollHeight > element.clientHeight + 1,
    wraps: element.scrollWidth <= element.clientWidth + 1,
  }));
  assert.deepEqual(shape, { clamp: '3', cut: true, wraps: true });
  await tombstoneBar.getByRole('button', { name: 'Open New Room' }).click(PATIENCE);
  await page.getByTestId('room-title').getByText('New hall').waitFor(PATIENCE);

  // /converttodm makes the room a direct chat with whoever has been in it
  // longest, and with nobody else.
  // The account's list has it as a direct chat, so it is opened by address.
  await page.evaluate((roomId) => {
    window.location.hash = `#/direct/${encodeURIComponent(roomId)}/`;
  }, parlor);
  await page.getByTestId('room-title').getByText('Parlor').waitFor(PATIENCE);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click();
  // What is typed before the browser places the caret is dropped; type again
  // until it is all there, as `say` does.
  await eventually(async () => {
    await page.keyboard.type('/converttodm');
    if ((await composer.innerText()).trim() === '/converttodm') return true;
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    return false;
  });
  await page.locator('button').getByText('/converttodm', { exact: true }).click(PATIENCE);
  await page.keyboard.press('Enter');
  await eventually(
    async () => (await me.getAccountData('m.direct'))[friend.userId]?.includes(parlor),
    PATIENCE
  );
  assert.deepEqual(await me.getAccountData('m.direct'), {
    [friend.userId]: [parlor],
    [elsewhere]: [farAway],
    [ghost]: [],
  });

  // Kicked while looking at the room: it leaves the list, and the room turns
  // into its join screen, as in v1.9.3. Where the sync never says so
  // (Continuwuity), two checks of the room on screen, half a minute apart,
  // find it: the first half a minute after the room opens.
  const REMOVAL = { timeout: 120_000 };
  const goHome = () =>
    page.evaluate(() => {
      window.location.hash = '#/home/';
    });
  const removedWhileOpen = async (roomId, name, said, remove) => {
    await goHome();
    await page.locator(`[data-room-id="${roomId}"]`).getByText(name).click(PATIENCE);
    await timeline.getByText(said).waitFor(PATIENCE);
    await remove();
    await page.getByText(said).waitFor({ state: 'detached', ...REMOVAL });
    await page.getByRole('button', { name: 'Join', exact: true }).waitFor(REMOVAL);
    await page.locator(`[data-room-id="${roomId}"]`).waitFor({ state: 'detached', ...PATIENCE });
  };
  await removedWhileOpen(porch, 'Porch', 'mind the steps', () =>
    friend.post(`/rooms/${encodeURIComponent(porch)}/kick`, {
      user_id: me.userId,
      reason: 'too loud',
    })
  );
  await removedWhileOpen(gate, 'Gate', 'gate closes at nine', () =>
    friend.post(`/rooms/${encodeURIComponent(gate)}/ban`, { user_id: me.userId, reason: 'spam' })
  );
  // Banned, and trying to say something: the refusal has the room checked
  // at once, and a check of the room on screen half a minute later confirms
  // it.
  await removedWhileOpen(bench, 'Bench', 'wet paint', async () => {
    await friend.post(`/rooms/${encodeURIComponent(bench)}/ban`, { user_id: me.userId });
    // Where the sync brings the ban, the composer may be gone already.
    await say(page, 'can I sit here?').catch(() => undefined);
  });

  // An upgrade through the room's settings: the old room says it was
  // replaced and leads to the new one, which leads back.
  await goHome();
  await page.locator(`[data-room-id="${shed}"]`).getByText('Shed').click(PATIENCE);
  await timeline.getByText('tools go here').waitFor(PATIENCE);
  const settings = await openRoomSettings(page, 'Advanced', PATIENCE);
  await settings.getByRole('button', { name: 'Upgrade this room' }).click(PATIENCE);
  const upgrade = page.getByTestId('settings-question');
  await upgrade.getByRole('button', { name: 'Upgrade', exact: true }).click(PATIENCE);
  await settings.getByRole('button', { name: 'Open the new room' }).waitFor(PATIENCE);
  // The question closes once the homeserver has answered, which can be
  // after the replacement already shows (Synapse sends the tombstone before
  // it finishes): until then Escape would close nothing.
  await upgrade.waitFor({ state: 'detached', ...PATIENCE });
  await closeSettings(page, PATIENCE);
  await tombstoneBar.getByRole('button', { name: 'Open New Room' }).click(PATIENCE);
  await page.getByRole('button', { name: 'Open Old Room' }).click(PATIENCE);
  await timeline.getByText('tools go here').waitFor(PATIENCE);
  await tombstoneBar.waitFor(PATIENCE);

  // A blocked user's messages leave the room that is open.
  await goHome();
  await page.locator(`[data-room-id="${yard}"]`).getByText('Yard').click(PATIENCE);
  const noise = timeline.getByText('noise from over the fence');
  await noise.waitFor(PATIENCE);
  const openProfile = (person) =>
    timeline
      .locator(`button[data-user-id="${person.userId}"]`)
      .filter({ has: page.locator('svg, img') })
      .first()
      .click();
  const profile = page.getByTestId('user-profile');
  const shownBanner = () =>
    page.evaluate(
      () =>
        document.querySelector('[data-testid="profile-banner"] img')?.getAttribute('src') ?? null
    );
  /**
   * Waits until a banner other than `before` is drawn, and says how wide the
   * homeserver gave it. The one before stays under it until then.
   */
  const drawnBanner = async (before = null) => {
    const banner = await page.waitForFunction(
      (old) => {
        const all = document.querySelectorAll('[data-testid="profile-banner"]');
        const [only] = all;
        if (all.length !== 1 || only.getAttribute('data-drawn') !== 'true') return null;
        const image = [...only.querySelectorAll('img')].at(-1);
        return image && image.getAttribute('src') !== old ? image : null;
      },
      before,
      PATIENCE
    );
    return banner.evaluate((image) => /** @type {HTMLImageElement} */ (image).naturalWidth);
  };

  // One's own banner is set on one's own card: first where there is none,
  // then in place of one that another app keeps under both names.
  await openProfile(me);
  const banners = async () => {
    const kept = await me.get(profileOf(me));
    return [kept[ACCEPTED], kept[UNSTABLE]];
  };
  const setBanner = async (button, color) => {
    const before = await shownBanner();
    const chooser = page.waitForEvent('filechooser');
    await profile.getByRole('button', { name: button, exact: true }).click(PATIENCE);
    const buffer = drawnPicture(1200, 900, () => color);
    await (await chooser).setFiles({ name: 'garden.png', mimeType: 'image/png', buffer });
    const box = page.getByTestId('banner-box');
    await box.getByRole('button', { name: 'Save', exact: true }).click(PATIENCE);
    await box.waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await drawnBanner(before), 1200);
  };
  await setBanner('Add banner', [40, 60, 200]);
  const [none, first] = await banners();
  assert.equal(none, undefined, 'only the usual name is written');
  assert.match(first, /^mxc:\/\//);
  await me.put(`${profileOf(me)}/${ACCEPTED}`, { [ACCEPTED]: friendsBanner });
  await setBanner('Change banner', [40, 160, 80]);
  const [accepted, unstable] = await banners();
  assert.equal(accepted, unstable, 'both names have the new banner');
  assert.ok(![first, friendsBanner].includes(accepted), 'and it is another one');
  await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached', ...PATIENCE });

  await openProfile(friend);
  await profile.waitFor(PATIENCE);
  assert.ok((await drawnBanner()) > 0);
  // Reporting the user first: the report reaches the homeserver, or the
  // card says the homeserver does not take reports of users.
  await profile.getByRole('button', { name: /^More about / }).click();
  await page.getByRole('menuitem', { name: 'Report…' }).click();
  const question = page.getByTestId('profile-question');
  await question.getByLabel('Reason').fill('Noise over the fence at night');
  // A press on what only just came does nothing: it was meant for what was there.
  await page.waitForTimeout(600);
  await question.getByRole('button', { name: 'Report', exact: true }).click();
  const reported = profile.getByText('Report sent.');
  const unsupported = profile.getByText('Your homeserver doesn’t support reporting people.', {
    exact: false,
  });
  await reported.or(unsupported).waitFor(PATIENCE);
  userReport = (await reported.isVisible()) ? 'taken' : 'unsupported';
  await profile
    .getByRole('button', { name: userReport === 'taken' ? 'Close' : 'Cancel', exact: true })
    .click();
  await profile.getByRole('button', { name: /^More about / }).click();
  await page.getByRole('menuitem', { name: 'Block', exact: true }).click();
  await eventually(async () => {
    const list = await me.getAccountData('m.ignored_user_list').catch(() => ({}));
    return !!list.ignored_users?.[friend.userId];
  }, PATIENCE);
  await profile.getByText('You blocked them').waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await noise.waitFor({ state: 'detached', ...PATIENCE });

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
  const restore = [];
  try {
    await run(page, restore);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  } finally {
    await Promise.all(restore.map((undo) => undo()));
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      tombstone: true,
      convertToDm: true,
      removed: true,
      upgrade: true,
      banner: true,
      userReport,
      block: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
