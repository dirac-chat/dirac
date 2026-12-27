// Drives the member list and user profiles of the real app against a real
// homeserver: the list under its power tags, search, a profile opened from
// the list and from a message, a power change, the founder's way to the
// room's permissions, presence, kicking, inviting, banning and their undoing,
// and the list's filters and orders. It needs what the `app` suite needs, and three
// accounts, on a homeserver that keeps presence.

import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { watchKeptShown } from './support/keptShown.mjs';
import { teardown } from './support/teardown.mjs';
import { closeSettings, openPage, settingsOf } from './support/openSettings.mjs';
import { invitePerson } from './support/invitePeople.mjs';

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

// The app reaches the homeserver through a proxy that counts its presence
// requests: the backend runs in a shared worker, whose requests the browser
// does not report.
const presenceRequests = [];
let appHomeserver = '';
const proxy = http.createServer((request, response) => {
  if (/\/_matrix\/client\/[^/]+\/presence\//.test(request.url)) {
    presenceRequests.push({ method: request.method, url: request.url, at: Date.now() });
  }
  const target = new URL(request.url, homeserver);
  // A homeserver that names its address in `.well-known` would send the app
  // around the proxy: it names the proxy instead.
  if (request.url.startsWith('/.well-known/matrix/client')) {
    response.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    response.end(JSON.stringify({ 'm.homeserver': { base_url: appHomeserver } }));
    return;
  }
  const upstream = http.request(
    target,
    { method: request.method, headers: { ...request.headers, host: target.host } },
    (answer) => {
      response.writeHead(answer.statusCode, answer.headers);
      answer.pipe(response);
    }
  );
  upstream.on('error', () => response.destroy());
  request.pipe(upstream);
});
await new Promise((resolve) => {
  proxy.listen(0, '127.0.0.1', () => resolve(undefined));
});
appHomeserver = `http://127.0.0.1:${
  /** @type {import('node:net').AddressInfo} */ (proxy.address()).port
}`;

const loginUrl = `${base}/#/login/${encodeURIComponent(appHomeserver)}/`;
const PATIENCE = { timeout: 60_000 };
// The app asks again about someone whose presence stays the same ever less
// often, up to every five minutes in a profile, and at once when a profile
// opens: opened again (`lookAgain`), a change of theirs shows at once.
const PRESENCE_PATIENCE = { timeout: 40_000 };

const errors = [];
const consoleLines = [];
/** @type {ReturnType<typeof keepPresence> | undefined} */
let friendPresence;
const down = teardown();

/**
 * Keeps another account's presence at `state` as a client of theirs would:
 * it says so now and every 15 seconds, since a homeserver takes someone who
 * stopped saying anything for gone. A homeserver that limits how often it is
 * told is asked again after a pause.
 */
const keepPresence = (account) => {
  let state = 'online';
  let timer;
  let stopped = false;
  const tell = async (attempt = 0) => {
    clearTimeout(timer);
    if (stopped) return;
    try {
      await account.put(`/presence/${encodeURIComponent(account.userId)}/status`, {
        presence: state,
      });
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => {
        setTimeout(resolve, 11_000);
      });
      await tell(attempt + 1);
      return;
    }
    // A tell under way when it is stopped sets no timer after it, which
    // would keep the suite from ending.
    if (!stopped) timer = setTimeout(() => tell().catch(() => undefined), 15_000);
  };
  return {
    set: (next) => {
      state = next;
      return tell();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);
  const localpart = (userId) => userId.slice(1).split(':')[0];
  friendPresence = keepPresence(friend);
  await friendPresence.set('online');

  // A room with a moderator in it, who has said something.
  const hall = await me.createRoom({
    name: 'Guild hall',
    preset: 'private_chat',
    invite: [friend.userId],
    // The room's creator is left out: newer room versions give creators
    // their power without listing them, and refuse a list that names one.
    power_level_content_override: { users: { [friend.userId]: 50 } },
  });
  await friend.join(hall);
  await friend.send(hall, 'reporting for duty');
  // A second room both are in, for the mutual rooms of the profile.
  const annex = await me.createRoom({
    name: 'Annex',
    preset: 'private_chat',
    invite: [friend.userId],
  });
  await friend.join(annex);

  const memberEvent = (userId) =>
    me
      .get(`/rooms/${encodeURIComponent(hall)}/state/m.room.member/${encodeURIComponent(userId)}`)
      .catch(() => ({}));
  const membershipIs = (userId, membership) =>
    eventually(async () => (await memberEvent(userId)).membership === membership, PATIENCE);
  const powerLevels = () => me.get(`/rooms/${encodeURIComponent(hall)}/state/m.room.power_levels/`);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${hall}"]`).getByText('Guild hall').click(PATIENCE);
  const timeline = page.getByTestId('timeline');
  await timeline.getByText('reporting for duty').waitFor(PATIENCE);

  // The member list opens from the header, with everyone under their power.
  const membersButton = page.getByRole('button', { name: 'Members', exact: true });
  const drawer = page.getByTestId('members-drawer');
  if ((await drawer.count()) === 0) await membersButton.click();
  await drawer.getByText('2 Members').waitFor(PATIENCE);
  const row = (userId) => drawer.locator(`[data-user-id="${userId}"]`);
  const presenceIn = (locator, state) => locator.locator(`[data-presence="${state}"]`);
  await row(me.userId).waitFor(PATIENCE);
  await row(friend.userId).waitFor(PATIENCE);
  // Both are online: the account because the app is in use, the friend
  // because their client says so.
  await presenceIn(row(me.userId), 'online').waitFor(PATIENCE);
  await presenceIn(row(friend.userId), 'online').waitFor(PATIENCE);
  await drawer.getByText(/^(Founder|Admin) — 1$/).waitFor(PATIENCE);
  await drawer.getByText('Moderator — 1').waitFor(PATIENCE);
  const order = await drawer
    .locator('[data-user-id]')
    .evaluateAll((rows) => rows.map((element) => element.getAttribute('data-user-id')));
  assert.deepEqual(order, [me.userId, friend.userId]);

  // It closes and opens again from the header, and a wide window remembers
  // which. The search bar sits in the room's header, above the column.
  await page.getByTestId('header-search-bar').first().waitFor(PATIENCE);
  await membersButton.click();
  await drawer.waitFor({ state: 'detached' });
  await membersButton.click();
  await drawer.waitFor();

  // A search narrows it down: the member count's magnifier swaps the field in.
  await drawer.getByRole('button', { name: 'Find a member' }).click();
  const search = drawer.locator('#members-drawer-search');
  await search.fill(localpart(friend.userId));
  await drawer.getByText('1 Result').waitFor(PATIENCE);
  assert.equal(await row(me.userId).count(), 0);
  // The filtered list stays while the members change underneath: a new
  // name for the one found never empties the list or shows everyone.
  const stopWatching = await watchKeptShown(page, {
    shown: [`[data-testid="members-drawer"] [data-user-id="${friend.userId}"]`],
    hidden: [`[data-testid="members-drawer"] [data-user-id="${me.userId}"]`],
  });
  const friendMember = await memberEvent(friend.userId);
  await friend.setState(hall, 'm.room.member', friend.userId, {
    ...friendMember,
    displayname: 'Filtered friend',
  });
  await row(friend.userId).getByText('Filtered friend').waitFor(PATIENCE);
  await page.waitForTimeout(1000);
  const kept = await stopWatching();
  assert.deepEqual(kept.broken, [], `the member filter flashed (${kept.checks} checks)`);
  await friend.setState(hall, 'm.room.member', friend.userId, friendMember);
  await row(friend.userId)
    .getByText('Filtered friend')
    .waitFor({ state: 'detached', ...PATIENCE });
  await search.fill('');
  await row(me.userId).waitFor(PATIENCE);

  // A member's profile opens beside the list: who they are, their power, and
  // the rooms shared with them.
  const profile = page.getByTestId('user-profile');

  // The account created the room (of version 12, the homeservers' default):
  // its own profile names it a founder, and leads to the room's permissions.
  const openPermissions = async () => {
    await profile.getByText('Founder', { exact: true }).waitFor(PATIENCE);
    await profile.getByRole('button', { name: /^More about / }).click();
    await page.getByRole('menuitem', { name: 'Permissions' }).click();
  };
  await row(me.userId).click();
  await openPermissions();
  const permissions = settingsOf(page).getByRole('heading', { level: 1, name: 'Permissions' });
  await permissions.waitFor(PATIENCE);
  await closeSettings(page, PATIENCE);
  // Opened in a space, the settings offer access to the space's members.
  const server = me.userId.split(':').slice(1).join(':');
  const keep = await me.createRoom({
    name: 'Keep',
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
    initial_state: [{ type: 'm.space.child', state_key: hall, content: { via: [server] } }],
  });
  await page.goto(`${base}/#/${encodeURIComponent(keep)}/lobby/`);
  await page.getByTestId('browse-rooms').waitFor(PATIENCE);
  await page.getByTestId('space-room-list').locator(`[data-room-id="${hall}"]`).click(PATIENCE);
  await timeline.getByText('reporting for duty').waitFor(PATIENCE);
  if ((await drawer.count()) === 0) await membersButton.click();
  await row(me.userId).click(PATIENCE);
  await openPermissions();
  await permissions.waitFor(PATIENCE);
  await openPage(page, 'Access', PATIENCE);
  await settingsOf(page)
    .getByRole('button', { name: /^Who can join: / })
    .click(PATIENCE);
  await page.getByRole('menuitemradio', { name: 'Members of Keep', exact: true }).waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached', ...PATIENCE });
  await closeSettings(page, PATIENCE);
  // Home does not list a room of a space: its address goes back to the
  // space. The room is drawn again there while the last screen stays, so
  // the steps wait for it listed in the space's own list.
  await page.goto(`${base}/#/home/${encodeURIComponent(hall)}/`);
  await page.waitForFunction(
    ([space, room]) =>
      decodeURIComponent(window.location.hash).startsWith(`#/${space}/${room}`) &&
      !!document.querySelector(`[data-room-id="${room}"]`) &&
      !!document
        .querySelector('[data-testid="timeline"]')
        ?.textContent.includes('reporting for duty'),
    [keep, hall],
    PATIENCE
  );
  await drawer.waitFor(PATIENCE);
  await row(friend.userId).waitFor(PATIENCE);
  await row(friend.userId).click();
  await profile.getByText(friend.userId, { exact: true }).waitFor(PATIENCE);
  await profile.getByText('2 mutual rooms').waitFor(PATIENCE);

  // Their power is changed from the profile.
  await profile.getByRole('button', { name: 'Role: Moderator' }).click();
  await page.getByRole('menuitemradio', { name: 'Member' }).click();
  await eventually(async () => !(await powerLevels()).users?.[friend.userId], PATIENCE);
  await profile.getByRole('button', { name: 'Role: Member', exact: true }).waitFor(PATIENCE);
  await drawer.getByText('Member — 1').waitFor(PATIENCE);

  // The profile shows their presence too.
  await presenceIn(profile, 'online').waitFor(PATIENCE);

  // A hidden page asks nothing about anyone else, and the account stays
  // online for as long as the app syncs, longer than a homeserver keeps a
  // device it does not hear from, as Dirac 1.9 stayed online while it ran.
  // Nothing is changed meanwhile, so a status message stays as it is:
  // Tuwunel takes the state from the sync, Continuwuity from an empty read
  // marker every few minutes, and Synapse from one every 27 seconds.
  const setHidden = (hidden) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => (value ? 'hidden' : 'visible'),
      });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  const requestsSince = (since, method, about) =>
    presenceRequests.filter(
      (request) =>
        request.at >= since &&
        request.method === method &&
        (!about || request.url.includes(encodeURIComponent(about)) || request.url.includes(about))
    ).length;
  const othersSince = (since) =>
    presenceRequests.filter(
      (request) =>
        request.at >= since &&
        request.method === 'GET' &&
        !request.url.includes(encodeURIComponent(me.userId)) &&
        !request.url.includes(me.userId)
    ).length;
  assert.ok(requestsSince(0, 'GET') > 0, 'the presence checks are seen');
  const tuwunel = await fetch(`${homeserver}/_tuwunel/server_version`)
    .then((answer) => (answer.ok ? answer.text() : ''))
    .then((text) => text.includes('Tuwunel'))
    .catch(() => false);
  const myPresence = () => friend.get(`/presence/${encodeURIComponent(me.userId)}/status`);
  // The account is online first (on Synapse in a browser the homeserver is
  // found out by what it does, which takes a few seconds), then hidden.
  await eventually(async () => (await myPresence()).presence === 'online', PATIENCE);
  await new Promise((resolve) => {
    setTimeout(resolve, 5_000);
  });
  await setHidden(true);
  await new Promise((resolve) => {
    setTimeout(resolve, 2_000);
  });
  const hiddenFrom = Date.now();
  await new Promise((resolve) => {
    setTimeout(resolve, 45_000);
  });
  const seen = await myPresence();
  assert.equal(
    seen.presence,
    'online',
    `the account while hidden: ${JSON.stringify(seen)}; own presence requests: ${JSON.stringify(
      presenceRequests
        .filter((r) => r.url.includes(encodeURIComponent(me.userId)) || r.url.includes(me.userId))
        .map((r) => `${r.method} +${r.at - hiddenFrom}`)
    )}`
  );
  assert.equal(othersSince(hiddenFrom), 0, 'presence checks while hidden');
  // The one change that takes the account online on Synapse, once a session,
  // and read markers from there; none on Tuwunel and Continuwuity.
  const continuwuity = await fetch(`${homeserver}/_continuwuity/server_version`)
    .then((answer) => answer.ok)
    .catch(() => false);
  assert.ok(
    requestsSince(0, 'PUT', me.userId) <= (tuwunel || continuwuity ? 0 : 1),
    `presence changed: ${requestsSince(0, 'PUT', me.userId)}`
  );
  // Hidden, the account's own presence is read no more on Tuwunel, every few
  // minutes on Continuwuity, and with every second marker on Synapse.
  const ownReads = requestsSince(hiddenFrom, 'GET', me.userId);
  if (tuwunel) {
    assert.equal(ownReads, 0, 'own presence read on Tuwunel');
  } else {
    assert.ok(ownReads <= 1, `own presence read while hidden: ${ownReads}`);
  }
  await setHidden(false);

  // Their presence follows them once their profile opens: away from the
  // keyboard, then gone, each in the list and on the profile.
  const lookAgain = async () => {
    await page.keyboard.press('Escape');
    await profile.waitFor({ state: 'detached' });
    // An answer of the last ten seconds counts still.
    await new Promise((resolve) => {
      setTimeout(resolve, 11_000);
    });
    await row(friend.userId).click();
  };
  await friendPresence.set('unavailable');
  let changed = Date.now();
  await lookAgain();
  await presenceIn(row(friend.userId), 'unavailable').waitFor(PRESENCE_PATIENCE);
  await presenceIn(profile, 'unavailable').waitFor(PRESENCE_PATIENCE);
  const shownAway = Date.now() - changed;
  await friendPresence.set('offline');
  changed = Date.now();
  await lookAgain();
  try {
    await eventually(
      async () => (await row(friend.userId).locator('[data-presence]').count()) === 0,
      PRESENCE_PATIENCE
    );
  } catch {
    const badge = await row(friend.userId)
      .locator('[data-presence]')
      .first()
      .getAttribute('data-presence');
    const said = await friend.get(`/presence/${encodeURIComponent(friend.userId)}/status`);
    assert.fail(`still shown ${badge} once offline; the homeserver says ${JSON.stringify(said)}`);
  }
  console.log(
    `presence shown after a change: away ${shownAway} ms, offline ${Date.now() - changed} ms`
  );
  // They alone are under "Offline": the account itself is still here. The
  // list groups nobody anew under the pointer.
  await page.mouse.move(700, 5);
  await drawer.getByText('Offline — 1').waitFor(PATIENCE);
  assert.equal(await row(me.userId).locator('[data-presence]').count(), 1);
  // The profile follows too: away, as the homeserver last saw them.
  await presenceIn(profile, 'offline').waitFor(PRESENCE_PATIENCE);
  assert.equal(await profile.locator('[data-presence="unavailable"]').count(), 0);
  friendPresence.stop();

  // Presence turned off in the settings: the list shows nobody's, groups
  // and dims nobody by it, and nothing is asked about anyone else.
  const setShowPresence = async (value) => {
    await page.evaluate((show) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      settings.showPresence = show;
      localStorage.setItem('settings', JSON.stringify(settings));
    }, value);
    await page.reload();
    await timeline.getByText('reporting for duty').waitFor(PATIENCE);
    if ((await drawer.count()) === 0) await membersButton.click();
    await row(friend.userId).waitFor(PATIENCE);
  };
  await setShowPresence(false);
  const offFrom = Date.now();
  await row(friend.userId).click();
  await profile.getByText(friend.userId, { exact: true }).waitFor(PATIENCE);
  await new Promise((resolve) => {
    setTimeout(resolve, 10_000);
  });
  assert.equal(await drawer.locator('[data-presence]').count(), 0, 'presence in the list');
  assert.equal(await profile.locator('[data-presence]').count(), 0, 'presence in the profile');
  assert.equal(await drawer.getByText(/^Offline — /).count(), 0, 'an Offline heading');
  assert.equal(othersSince(offFrom), 0, 'presence checks with presence off');
  await page.keyboard.press('Escape');
  await setShowPresence(true);
  // Loaded again, Dirac has only their last message to go by besides the
  // homeserver: someone who wrote in the last five minutes counts as there.
  await drawer.getByText('Offline — 1').waitFor({ timeout: 330_000 });
  await row(friend.userId).click();
  await presenceIn(profile, 'offline').waitFor(PRESENCE_PATIENCE);

  // They are kicked, with a reason the profile then shows.
  const question = page.getByTestId('profile-question');
  const choose = async (entry) => {
    await profile.getByRole('button', { name: /^More about / }).click();
    await page.getByRole('menuitem', { name: entry, exact: true }).click();
  };
  // A press on what only just came does nothing: it was meant for what was there.
  const settle = () => page.waitForTimeout(600);
  await choose('Kick…');
  await question.getByLabel('Reason').fill('left the gate open');
  await settle();
  await question.getByRole('button', { name: 'Kick', exact: true }).click();
  await membershipIs(friend.userId, 'leave');
  assert.equal((await memberEvent(friend.userId)).reason, 'left the gate open');
  await profile.getByText('Kicked from Guild hall').waitFor(PATIENCE);
  await profile.getByText('left the gate open').waitFor(PATIENCE);
  await drawer.getByText('1 Member', { exact: true }).waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached' });

  // The list has them under those who were kicked, not under those who
  // left. From there they are banned, and unbanned again.
  const pickFrom = async (from, to) => {
    await drawer.getByRole('button', { name: from, exact: true }).click();
    await page.getByRole('button', { name: to, exact: true }).click();
  };
  await pickFrom('Filter: Joined', 'Left');
  await drawer.getByText('No "Left" Members').waitFor(PATIENCE);
  assert.equal(await row(friend.userId).count(), 0, 'a kicked member under Left');
  await pickFrom('Filter: Left', 'Kicked');
  await row(friend.userId).click(PATIENCE);
  await choose('Ban…');
  await question.waitFor(PATIENCE);
  await settle();
  await question.getByRole('button', { name: 'Ban', exact: true }).click();
  await membershipIs(friend.userId, 'ban');
  await profile.getByText('Banned from Guild hall').waitFor(PATIENCE);
  await settle();
  await profile.getByRole('button', { name: 'Unban', exact: true }).click();
  await membershipIs(friend.userId, 'leave');
  await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached' });

  // Someone is invited from the room's menu, and the invitation is taken
  // back from their profile.
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await invitePerson(page, stranger.userId, 'come and see');
  await membershipIs(stranger.userId, 'invite');
  await page.keyboard.press('Escape');
  await pickFrom('Filter: Kicked', 'Invited');
  await row(stranger.userId).click(PATIENCE);
  await profile.getByText('Invited to Guild hall').waitFor(PATIENCE);
  await profile.getByText('come and see').waitFor(PATIENCE);
  await settle();
  await profile.getByRole('button', { name: 'Cancel invite' }).click();
  await membershipIs(stranger.userId, 'leave');
  await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached' });

  // Both are among those someone else removed now, and the list orders them
  // by when that was: the invitation was taken back after the unban.
  await pickFrom('Filter: Invited', 'Kicked');
  await row(stranger.userId).waitFor(PATIENCE);
  await row(friend.userId).waitFor(PATIENCE);
  const listed = () =>
    drawer
      .locator('[data-user-id]')
      .evaluateAll((rows) => rows.map((element) => element.getAttribute('data-user-id')));
  await pickFrom('Sort: A to Z', 'Newest');
  await eventually(
    async () => JSON.stringify(await listed()) === JSON.stringify([stranger.userId, friend.userId]),
    PATIENCE
  );
  await pickFrom('Sort: Newest', 'Oldest');
  await eventually(
    async () => JSON.stringify(await listed()) === JSON.stringify([friend.userId, stranger.userId]),
    PATIENCE
  );
  // The order is kept as a setting: it goes back for the steps that follow.
  await pickFrom('Sort: Oldest', 'A to Z');
  await pickFrom('Filter: Kicked', 'Joined');

  // The composer's commands do the same from the keyboard: a command is
  // picked from the suggestions, and what follows are its arguments.
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const runCommand = async (name, rest) => {
    await composer.click();
    await page.keyboard.type(`/${name}`);
    await page.locator('button').getByText(`/${name}`, { exact: true }).click(PATIENCE);
    await page.keyboard.type(rest);
    await page.keyboard.press('Enter');
  };
  await runCommand('myroomnick', 'Quartermaster');
  await eventually(
    async () => (await memberEvent(me.userId)).displayname === 'Quartermaster',
    PATIENCE
  );
  await runCommand('invite', `${stranger.userId} -r join us`);
  await membershipIs(stranger.userId, 'invite');
  assert.equal((await memberEvent(stranger.userId)).reason, 'join us');
  await runCommand('disinvite', stranger.userId);
  await membershipIs(stranger.userId, 'leave');
  // It removes nobody who has joined by now, and says so.
  await runCommand('invite', stranger.userId);
  await membershipIs(stranger.userId, 'invite');
  await stranger.join(hall);
  await runCommand('disinvite', `${stranger.userId} ${friend.userId}`);
  await page
    .getByText(
      `${stranger.userId} has already joined this room. ${friend.userId} has no pending invitation to this room.`
    )
    .waitFor(PATIENCE);
  await membershipIs(stranger.userId, 'join');
  await timeline.getByText('Quartermaster').first().waitFor(PATIENCE);

  // A click on who wrote a message opens the same profile, and from there a
  // conversation with them.
  await timeline
    .locator(`button[data-user-id="${friend.userId}"]`)
    .filter({ has: page.locator('svg, img') })
    .first()
    .click();
  await profile.getByText(friend.userId, { exact: true }).waitFor(PATIENCE);
  await profile.getByRole('button', { name: 'Message', exact: true }).click();
  await page.waitForURL(/#\/home\/new-chat\/(?:\?|$)/, PATIENCE);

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
        homeserverList: [appHomeserver],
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
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  if (process.env.ROOM_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      list: true,
      profile: true,
      presence: true,
      moderation: true,
      commands: true,
    })
  );
  await down.step('closing the page', () => context.close());
} finally {
  await down.step('stopping the friend', () => friendPresence?.stop());
  await down.step('closing the proxy', () => {
    proxy.close();
    proxy.closeAllConnections();
  });
  await down.step('closing the browser', () => browser.close());
}
