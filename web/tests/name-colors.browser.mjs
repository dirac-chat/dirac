// Name colors from profile pictures, against a real homeserver: with the
// switch in Settings > Messages off, names have their role's color; with it
// on, a sender's name in the timeline, in a reply line and on their profile
// takes the hue of their picture, at once after a reload, and follows a new
// picture, and a search result shows the color the timeline shows; a sender
// without a picture keeps the role's color, and the member list is as before.
// Needs a homeserver and four accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';
import { openRoomSearchPage } from './support/searchResults.mjs';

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

// OKLCH hue of an sRGB color, in degrees.
/** @param {number[]} color */
const hueOf = ([r8, g8, b8]) => {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [lin(r8), lin(g8), lin(b8)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return ((((Math.atan2(bb, a) * 180) / Math.PI) % 360) + 360) % 360;
};
const hueDistance = (x, y) => {
  const d = Math.abs(x - y) % 360;
  return d > 180 ? 360 - d : d;
};
const rgb = (css) => (/rgb\((\d+), (\d+), (\d+)\)/.exec(css ?? '') ?? []).slice(1).map(Number);
const takesHue = (css, picture) =>
  rgb(css).length === 3 && hueDistance(hueOf(rgb(css)), hueOf(picture)) <= 6;

/** @type {[number, number, number]} */
const RED = [214, 48, 49];
/** @type {[number, number, number]} */
const GREEN = [46, 160, 67];
/** @type {[number, number, number]} */
const BLUE = [41, 98, 214];
/** @type {[number, number, number]} */
const AMBER = [230, 150, 20];

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const red = await device(homeserver, accounts[1]);
  const green = await device(homeserver, accounts[2]);
  const blue = await device(homeserver, accounts[3]);
  // This account has no picture; the three others each a flat one.
  await red.setAvatar(await red.upload(png(64, RED)));
  await green.setAvatar(await green.upload(png(64, GREEN)));
  await blue.setAvatar(await blue.upload(png(64, BLUE)));

  const gallery = await me.createRoom({ name: 'Gallery', preset: 'public_chat' });
  await red.join(gallery);
  await green.join(gallery);
  await blue.join(gallery);
  const levels = await me.get(`/rooms/${encodeURIComponent(gallery)}/state/m.room.power_levels/`);
  // One of them moderates: with the switch on, the picture's color wins
  // over the role's for everyone.
  await me.setState(gallery, 'm.room.power_levels', '', {
    ...levels,
    users: { ...levels.users, [green.userId]: 50 },
  });
  const crimson = await red.send(gallery, 'crimson sails');
  await green.send(gallery, 'meadow grass');
  await blue.send(gallery, 'deep water');
  await me.send(gallery, 'last word');
  await blue.sendEvent(gallery, 'm.room.message', {
    msgtype: 'm.text',
    body: 'answering the sails',
    'm.relates_to': { 'm.in_reply_to': { event_id: crimson } },
  });

  // The color each name has in its first frame after a load, for the check
  // that a reload shows the picture's color at once.
  await page.addInitScript(() => {
    const first = {};
    window.firstNameColors = first;
    const look = () => {
      document.querySelectorAll('[data-item-id] button[data-user-id]').forEach((button) => {
        const id = button.getAttribute('data-user-id');
        if (button.textContent && first[id] === undefined) first[id] = button.style.color;
      });
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });

  await goOnUnverified(page);
  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const senderName = (text, userId) =>
    message(text).locator(`button[data-user-id="${userId}"]`).filter({ hasText: /./ });
  const colorOf = (locator) => locator.evaluate((element) => element.style.color);
  const shownColor = (locator) => locator.evaluate((element) => getComputedStyle(element).color);
  const replyName = () =>
    message('answering the sails').locator(`[data-event-id="${crimson}"] b`).first();
  const openGallery = async () => {
    await page.getByRole('link', { name: 'Gallery', exact: true }).click();
    await message('answering the sails').waitFor(PATIENCE);
  };
  await openGallery();
  // Every picture has loaded in the timeline.
  await eventually(
    async () => (await timeline.locator('img[data-image-loaded="true"]').count()) >= 3,
    PATIENCE
  );

  // Switch off: the role colors, as without the feature.
  const texts = {
    [red.userId]: 'crimson sails',
    [green.userId]: 'meadow grass',
    [blue.userId]: 'deep water',
    [me.userId]: 'last word',
  };
  const displayNames = Object.fromEntries(
    await Promise.all(
      Object.entries(texts).map(async ([userId, text]) => [
        userId,
        await senderName(text, userId).innerText(),
      ])
    )
  );
  const roleColors = Object.fromEntries(
    await Promise.all(
      Object.entries(texts).map(async ([userId, text]) => [
        userId,
        await eventually(async () => colorOf(senderName(text, userId)), PATIENCE),
      ])
    )
  );
  await replyName().waitFor(PATIENCE);
  const replyRoleColor = await shownColor(replyName());
  assert.equal(replyRoleColor, roleColors[red.userId], 'the reply line has the sender color');
  assert.equal(roleColors[red.userId], roleColors[blue.userId], 'members share the role color');
  assert.notEqual(roleColors[green.userId], roleColors[red.userId], 'the moderator differs');

  // The member list and the search before the switch, to compare after.
  const drawer = page.getByTestId('members-drawer');
  const membersButton = page.getByRole('button', { name: 'Members', exact: true });
  const memberColors = async () => {
    if (!(await drawer.count())) await membersButton.click();
    return Object.fromEntries(
      await Promise.all(
        Object.entries(displayNames).map(async ([userId, displayName]) => {
          const row = drawer.locator(`[data-user-id="${userId}"]`);
          const name = row.getByText(displayName, { exact: true });
          return [userId, await shownColor(name)];
        })
      )
    );
  };
  const membersBefore = await memberColors();
  const searchColors = async () => {
    await openRoomSearchPage(page, PATIENCE);
    const input = page.locator('input[name="searchInput"]');
    await input.fill('crimson');
    const result = page
      .getByTestId('search-result')
      .and(page.locator(`[data-event-id="${crimson}"]`));
    await eventually(async () => {
      await input.press('Enter');
      return result.waitFor({ timeout: 4_000 }).then(
        () => true,
        () => false
      );
    }, PATIENCE);
    const name = result.getByText(displayNames[red.userId], { exact: true });
    const found = await shownColor(name);
    await openGallery();
    return found;
  };
  const searchBefore = await searchColors();
  assert.equal(searchBefore, roleColors[red.userId], 'a search result has the role color');

  // The switch, in Settings > Messages, off by default.
  const setSwitch = async (on) => {
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'Messages', exact: true }).click();
    const toggle = page.getByTestId('picture-name-colors');
    await toggle.waitFor(PATIENCE);
    if ((await toggle.getAttribute('aria-checked')) !== String(on)) await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), String(on));
    await page.keyboard.press('Escape');
    await toggle.waitFor({ state: 'detached' });
  };
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Messages', exact: true }).click();
  assert.equal(await page.getByTestId('picture-name-colors').getAttribute('aria-checked'), 'false');
  await page.keyboard.press('Escape');
  await setSwitch(true);

  // Switch on: each name takes its picture's hue; the one without keeps its color.
  const pictures = { [red.userId]: RED, [green.userId]: GREEN, [blue.userId]: BLUE };
  await Promise.all(
    Object.entries(pictures).map(async ([userId, picture]) => {
      let seen;
      await eventually(async () => {
        seen = await colorOf(senderName(texts[userId], userId));
        return takesHue(seen, picture);
      }, PATIENCE).catch(() => {
        throw new Error(`${userId}'s name is ${seen}, not the hue of ${picture}`);
      });
    })
  );
  assert.equal(await colorOf(senderName(texts[me.userId], me.userId)), roleColors[me.userId]);
  const redColor = await colorOf(senderName(texts[red.userId], red.userId));
  assert.equal(await shownColor(replyName()), redColor, 'the reply line takes the picture color');

  // The profile's name, too.
  await senderName(texts[blue.userId], blue.userId).click({ button: 'right' });
  const profile = page.getByTestId('user-profile');
  await profile.waitFor(PATIENCE);
  let profileColor;
  await eventually(async () => {
    profileColor = await profile
      .getByText(displayNames[blue.userId], { exact: true })
      .first()
      .evaluate((element) => getComputedStyle(element).color);
    return takesHue(profileColor, BLUE);
  }, PATIENCE).catch(() => {
    throw new Error(`the profile's name is ${profileColor}`);
  });
  await eventually(async () => {
    if (await profile.count()) await page.keyboard.press('Escape');
    return (await profile.count()) === 0;
  }, PATIENCE);

  // A search result has the timeline's color; the member list is as it was.
  assert.deepEqual(await memberColors(), membersBefore, 'member list names keep their colors');
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.equal(await searchColors(), redColor, 'a search result takes the picture color');

  // A reload has the colors in the first frame the names are drawn in.
  await page.reload();
  await message('answering the sails').waitFor(PATIENCE);
  // A name is recorded in the frame after the one that adds it.
  await page.waitForFunction(
    (ids) => ids.every((id) => window.firstNameColors[id] !== undefined),
    [...Object.keys(pictures), me.userId],
    PATIENCE
  );
  const first = await page.evaluate(() => window.firstNameColors);
  Object.entries(pictures).forEach(([userId, picture]) =>
    assert.ok(takesHue(first[userId], picture), `${userId} was first drawn ${first[userId]}`)
  );
  assert.equal(first[me.userId], roleColors[me.userId]);

  // A new picture gives the name its color.
  await red.setAvatar(await red.upload(png(64, AMBER)));
  let changed;
  let changedReply;
  await eventually(async () => {
    changed = await colorOf(senderName(texts[red.userId], red.userId));
    changedReply = await shownColor(replyName());
    return takesHue(changed, AMBER) && changedReply === changed;
  }, PATIENCE).catch(() => {
    throw new Error(
      `after a new picture the name is ${changed} and the reply name is ${changedReply}`
    );
  });

  // Off again: the role colors.
  await setSwitch(false);
  await Promise.all(
    Object.entries(texts).map(([userId, text]) =>
      eventually(
        async () => (await colorOf(senderName(text, userId))) === roleColors[userId],
        PATIENCE
      )
    )
  );
  assert.equal(await searchColors(), searchBefore, 'a search result has the role color again');

  assert.deepEqual(errors, []);
};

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
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (line) => consoleLines.push(`${line.type()}: ${line.text()}`));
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
  console.log(JSON.stringify({ browser: browserName, nameColors: true }));
  await context.close();
} finally {
  await browser.close();
}
