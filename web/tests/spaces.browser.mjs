// Drives spaces in the real app against a real homeserver: the page that
// lists and arranges a space (adding existing rooms and spaces, creating a room inside
// it, joining, suggesting, reordering by drag and drop, removing, collapsing,
// the member list, the shortcuts of each row). Like the `app` suite it needs
// a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { closeSettings, openPage, settingsOf } from './support/openSettings.mjs';
import { inviteField, invitePerson } from './support/invitePeople.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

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
const SPACE = { type: 'm.space' };

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);
  const enc = encodeURIComponent;
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const menuItem = (name) => page.getByRole('button', { name, exact: true }).last();
  // A menu stays open behind the invite prompt it opened: both are closed.
  const closeInvite = async () => {
    // A press beside the box closes it only once the one picked is invited there too.
    await inviteField(page)
      .and(page.getByPlaceholder('Name, or address like @user:server', { exact: true }))
      .waitFor(PATIENCE);
    await page.mouse.click(2, 2);
    await inviteField(page).waitFor({ state: 'detached', ...PATIENCE });
    const invite = page.getByRole('button', { name: 'Invite', exact: true });
    if (await invite.count()) await page.keyboard.press('Escape');
    await eventually(async () => (await invite.count()) === 0, PATIENCE);
  };
  const stateOf = (roomId, type, stateKey = '') =>
    me.get(`/rooms/${enc(roomId)}/state/${type}/${enc(stateKey)}`).catch(() => undefined);
  const child = (spaceId, roomId) => stateOf(spaceId, 'm.space.child', roomId);
  /** The address of Browse Rooms in a space. */
  const lobbyPath = (spaceId) => `${base}/#/${enc(spaceId)}/lobby/`;

  // A space of this account's with nothing in it yet, rooms to put in it,
  // and a room of someone else's that the space lists before anything else.
  const fleet = await me.createRoom({
    name: 'Fleet',
    preset: 'public_chat',
    creation_content: SPACE,
  });
  const bridge = await me.createRoom({
    name: 'Bridge',
    topic: 'Command deck',
    preset: 'public_chat',
  });
  const enginesSpace = await me.createRoom({
    name: 'Engines',
    preset: 'public_chat',
    creation_content: SPACE,
  });
  const cargo = await friend.createRoom({
    name: 'Cargo',
    topic: 'Holds and crates',
    preset: 'public_chat',
    power_level_content_override: { invite: 50 },
  });
  await friend.send(cargo, 'crates stacked');
  await me.setState(fleet, 'm.space.child', cargo, { via: [friend.server] });
  await friend.join(fleet);
  // The friend is online throughout, as a client of theirs would say, so that
  // whenever the page's member list first asks, the answer is online.
  const sayOnline = () =>
    friend.put(`/presence/${enc(friend.userId)}/status`, { presence: 'online' }).catch(() => {});
  await sayOnline();
  setInterval(sayOnline, 15_000).unref();
  // A public space of someone else's that this account is not in.
  const harbor = await friend.createRoom({
    name: 'Harbor',
    topic: 'Berths for visitors',
    preset: 'public_chat',
    creation_content: SPACE,
  });

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await button('Sign In').click();
  await page.locator(`button[data-id="${fleet}"]`).click(PATIENCE);
  await page.waitForURL(/lobby/, PATIENCE);
  const browse = page.getByTestId('browse-rooms');
  const card = (roomId) => browse.locator(`[data-row="${roomId}"]`);
  const group = (spaceId) => browse.locator(`[data-group="${spaceId}"]`);
  const option = (name) => page.getByRole('menuitem', { name, exact: true });
  const whoCanJoin = (who) =>
    settingsOf(page).getByRole('button', { name: `Who can join: ${who}`, exact: true });
  /** On the open page Access of a room for invited people: lets others in too. */
  const letIn = async (who) => {
    await whoCanJoin('Invited people').click(PATIENCE);
    await page.getByRole('menuitemradio', { name: who, exact: true }).click(PATIENCE);
  };
  const existingChoice = (roomId) => page.locator(`button[data-room-id="${roomId}"][aria-pressed]`);

  // A room the account is not in shows what its homeserver says about it,
  // and is joined from its row, which then opens it.
  await card(cargo).getByText('Holds and crates').waitFor(PATIENCE);
  await button('Join: Cargo', card(cargo)).click();
  await button('Cargo', card(cargo)).click(PATIENCE);
  await page.getByTestId('room-title').getByText('Cargo', { exact: true }).waitFor(PATIENCE);
  await page.getByTestId('timeline').getByText('crates stacked').waitFor(PATIENCE);
  await page.goto(lobbyPath(fleet));

  // An existing room is added to the space.
  const root = group(fleet);
  await button('Add to Fleet', root).click(PATIENCE);
  await option('Existing room').click();
  await existingChoice(bridge).click(PATIENCE);
  await button('Apply Changes').click();
  await card(bridge).getByText('Command deck').waitFor(PATIENCE);
  const added = await eventually(async () => child(fleet, bridge), PATIENCE);
  assert.ok(added.via?.includes(me.server), `the child names a server: ${JSON.stringify(added)}`);
  assert.equal(added.auto_join, false);

  // A room is created inside the space. The space refuses it at first: the
  // box says so, offers to add it again, and does not create it twice.
  const controls = (values) =>
    page.evaluate((next) => {
      // @ts-expect-error: the test's own control, set up below
      Object.assign(window.spaceControls, next);
    }, values);
  await controls({ refuseLinks: 1 });
  const box = page.locator('form[data-create]');
  await button('Add to Fleet', root).click();
  await option('New room').click();
  await box.getByText('In Fleet', { exact: true }).waitFor(PATIENCE);
  await box.getByLabel('Name', { exact: true }).fill('Galley');
  await button('Create room', box).click();
  const notListed = box.getByTestId('left-over');
  await notListed
    .getByText('The room was created but isn’t listed in Fleet yet.')
    .waitFor(PATIENCE);
  assert.equal(await button('Create room', box).count(), 0, 'the room is not created twice');
  await button('Try again', notListed).click();
  await box.waitFor({ state: 'detached', ...PATIENCE });
  const galleyCard = root.locator('[data-row]').filter({ hasText: 'Galley' });
  await galleyCard.waitFor(PATIENCE);
  const galley = await galleyCard.getAttribute('data-row');
  // Its messages are encrypted, its members join it as those of the space,
  // and may join its calls.
  assert.equal((await stateOf(galley, 'm.room.encryption')).algorithm, 'm.megolm.v1.aes-sha2');
  assert.deepEqual((await stateOf(galley, 'm.room.join_rules')).allow, [
    { type: 'm.room_membership', room_id: fleet },
  ]);
  assert.equal(
    (await stateOf(galley, 'm.room.power_levels')).events['org.matrix.msc3401.call.member'],
    0
  );
  assert.ok((await child(fleet, galley))?.via?.length > 0, 'the new room is a child of the space');

  // An existing space is added below it, as a group of its own.
  await button('Add to Fleet', root).click();
  await option('Existing space').click();
  await existingChoice(enginesSpace).click(PATIENCE);
  await button('Apply Changes').click();
  await group(enginesSpace).getByRole('heading', { name: 'Engines' }).waitFor(PATIENCE);
  await eventually(async () => (await child(fleet, enginesSpace))?.via?.length > 0, PATIENCE);

  // A room is marked as suggested, and the rest of what the space says
  // about it stays.
  await button('Options for Bridge', card(bridge)).click();
  await option('Suggest room').click();
  await card(bridge).getByText('Suggested', { exact: true }).waitFor(PATIENCE);
  const suggested = await child(fleet, bridge);
  assert.equal(suggested.suggested, true);
  assert.equal(suggested.auto_join, false);
  assert.deepEqual(suggested.via, added.via);

  // While none has an order the rooms are listed by when the space last
  // changed what it says about them, so the room just suggested comes last.
  // One dragged to the top of the space is first from then on.
  const roomOrder = async () =>
    root
      .locator('[data-row]')
      .evaluateAll((rows) => rows.map((element) => element.getAttribute('data-row')));
  await eventually(
    async () => JSON.stringify(await roomOrder()) === JSON.stringify([cargo, galley, bridge]),
    PATIENCE
  );
  await button('Arrange', browse).click();
  const grip = await card(galley).locator('[data-grip]').boundingBox();
  const first = await card(cargo).boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + 4, grip.y - 12, { steps: 3 });
  await page.mouse.move(grip.x + 4, first.y + 6, { steps: 8 });
  await page.mouse.up();
  await eventually(
    async () => JSON.stringify(await roomOrder()) === JSON.stringify([galley, cargo, bridge]),
    PATIENCE
  );
  // Dropped before rooms without an order, it needs one itself, and nothing
  // that the space says about those behind it changes.
  await eventually(async () => typeof (await child(fleet, galley))?.order === 'string', PATIENCE);
  const behind = await Promise.all([cargo, bridge].map((id) => child(fleet, id)));
  assert.deepEqual(
    behind.map((content) => content.order),
    [undefined, undefined]
  );
  assert.equal(behind[1].suggested, true);
  await button('Done', browse).click();
  await button('Arrange', browse).waitFor(PATIENCE);

  // A room is taken out of the space.
  await button('Options for Galley', card(galley)).click();
  await pressSettled(option('Remove from Fleet'));
  await card(galley).waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await child(fleet, galley))?.via === undefined, PATIENCE);

  // A group folds and opens again.
  const fold = root.getByRole('button', { name: /^Rooms/ });
  await fold.click();
  await card(bridge).waitFor({ state: 'detached', ...PATIENCE });
  await fold.click();
  await card(bridge).waitFor(PATIENCE);

  // The space's members are listed beside the page, with their presence:
  // the account online because the app is in use, the friend because their
  // client says so.
  const drawer = page.getByTestId('members-drawer');
  if ((await drawer.count()) === 0) await button('Members', browse).click();
  await drawer.getByText('2 Members').waitFor(PATIENCE);
  await drawer.locator(`[data-user-id="${friend.userId}"]`).waitFor(PATIENCE);
  const onlineIn = (userId) =>
    drawer.locator(`[data-user-id="${userId}"] [data-presence="online"]`).waitFor(PATIENCE);
  await onlineIn(me.userId);
  await onlineIn(friend.userId);

  // A joined room's row invites to the room and opens its settings.
  await button('Options for Bridge', card(bridge)).click();
  await option('Invite people').click();
  await invitePerson(page, stranger.userId);
  await eventually(
    async () => (await stateOf(bridge, 'm.room.member', stranger.userId))?.membership === 'invite',
    PATIENCE
  );
  await closeInvite();
  await button('Options for Bridge', card(bridge)).click();
  await option('Room settings').click();
  await openPage(page, 'Access', PATIENCE);
  await closeSettings(page, PATIENCE);

  // A space below it is pinned to the sidebar from its heading.
  await button('Options for Engines', group(enginesSpace)).click();
  await option('Add to sidebar').click();
  await page.locator(`button[data-id="${enginesSpace}"]`).waitFor(PATIENCE);
  await eventually(async () => {
    const content = await me.getAccountData('in.cinny.spaces').catch(() => undefined);
    return JSON.stringify(content?.sidebar ?? []).includes(enginesSpace);
  }, PATIENCE);

  // The page itself invites to the space.
  await button('Invite people', browse).click();
  await inviteField(page).waitFor(PATIENCE);
  await closeInvite();

  // The space's own menu, beside its name, invites to it.
  await button('Space options').click();
  await menuItem('Invite').click();
  await invitePerson(page, stranger.userId);
  await eventually(
    async () => (await stateOf(fleet, 'm.room.member', stranger.userId))?.membership === 'invite',
    PATIENCE
  );
  await closeInvite();

  // The space's menu in the sidebar invites to it and opens its settings.
  await page.locator(`button[data-id="${fleet}"]`).click({ button: 'right' });
  await menuItem('Invite').click();
  await inviteField(page).waitFor(PATIENCE);
  await closeInvite();
  await page.locator(`button[data-id="${fleet}"]`).click({ button: 'right' });
  await menuItem('Space Settings').click();
  await openPage(page, 'Access', PATIENCE);
  await closeSettings(page, PATIENCE);

  // A room's row in the space's list invites to the room, if the account may.
  const navRow = (roomId) => page.locator(`div[data-room-id="${roomId}"]`);
  await navRow(bridge).hover();
  await button('Room options', navRow(bridge)).click();
  await menuItem('Invite').click();
  await invitePerson(page, friend.userId);
  await eventually(
    async () => (await stateOf(bridge, 'm.room.member', friend.userId))?.membership === 'invite',
    PATIENCE
  );
  await closeInvite();
  await navRow(cargo).hover();
  await button('Room options', navRow(cargo)).click();
  await menuItem('Mark as Read').waitFor(PATIENCE);
  assert.ok(await menuItem('Invite').isDisabled(), 'only a moderator may invite to Cargo');
  const levels = await friend.get(`/rooms/${enc(cargo)}/state/m.room.power_levels/`);
  await friend.setState(cargo, 'm.room.power_levels', '', { ...levels, invite: 0 });
  await eventually(async () => menuItem('Invite').isEnabled(), PATIENCE);
  await page.keyboard.press('Escape');

  // A room whose settings are opened in a space may be opened to the members
  // of the spaces it names as its parents: here the space below, not the
  // one the settings were opened in.
  const hold = await me.createRoom({ name: 'Hold', preset: 'private_chat' });
  await me.setState(fleet, 'm.space.child', hold, { via: [me.server] });
  await me.setState(enginesSpace, 'm.space.child', hold, { via: [me.server] });
  await me.setState(hold, 'm.space.parent', enginesSpace, { via: [me.server], canonical: true });
  await navRow(hold).first().waitFor(PATIENCE);
  await navRow(hold).first().hover();
  await button('Room options', navRow(hold).first()).click();
  await menuItem('Room Settings').click();
  await openPage(page, 'Access', PATIENCE);
  await letIn('Members of Engines');
  const rules = await eventually(async () => {
    const found = await stateOf(hold, 'm.room.join_rules');
    return found?.join_rule === 'restricted' && found;
  }, PATIENCE);
  assert.deepEqual(
    rules.allow,
    [{ type: 'm.room_membership', room_id: enginesSpace }],
    `only the space the room names may join: ${JSON.stringify(rules)} (${enginesSpace}, ${fleet})`
  );
  // The settings name the spaces whose members can now join.
  await whoCanJoin('Members of Engines').waitFor(PATIENCE);
  await closeSettings(page, PATIENCE);

  // A room that names as its parent a space the account is not in: the
  // account cannot check that the space lists it, so the space that lists it
  // and that the account is in stands in its place, and the settings name it.
  const wreck = await friend.createRoom({
    name: 'Wreck',
    preset: 'private_chat',
    creation_content: SPACE,
  });
  const keel = await me.createRoom({ name: 'Keel', preset: 'private_chat' });
  await me.setState(fleet, 'm.space.child', keel, { via: [me.server] });
  await friend.setState(wreck, 'm.space.child', keel, { via: [me.server] });
  await me.setState(keel, 'm.space.parent', wreck, { via: [me.server] });
  await navRow(keel).first().waitFor(PATIENCE);
  await navRow(keel).first().hover();
  await button('Room options', navRow(keel).first()).click();
  await menuItem('Room Settings').click();
  await openPage(page, 'Access', PATIENCE);
  await letIn('Members of Fleet');
  await whoCanJoin('Members of Fleet').waitFor(PATIENCE);
  // The page shows the choice at once, while the homeserver is told.
  const keelRules = await eventually(async () => {
    const found = await stateOf(keel, 'm.room.join_rules');
    return found?.join_rule === 'restricted' && found;
  }, PATIENCE);
  assert.deepEqual(
    keelRules,
    { join_rule: 'restricted', allow: [{ type: 'm.room_membership', room_id: fleet }] },
    `only the open space may join: ${JSON.stringify(keelRules)} (${fleet}, ${wreck})`
  );
  await closeSettings(page, PATIENCE);

  // A room whose box was closed before it was created, and that the space
  // refuses, is offered again on the space's page.
  await page.goto(lobbyPath(fleet));
  await controls({ refuseLinks: 1, holdCreate: true });
  await button('Add to Fleet', root).click(PATIENCE);
  await option('New room').click();
  await box.getByLabel('Name', { exact: true }).fill('Pantry');
  await button('Create room', box).click();
  await page.keyboard.press('Escape');
  await box.waitFor({ state: 'detached', ...PATIENCE });
  await controls({ holdCreate: false });
  const kept = browse.getByTestId('left-over');
  await kept.waitFor(PATIENCE);
  await button('Try again', kept).click();
  await kept.waitFor({ state: 'detached', ...PATIENCE });
  const pantryCard = root.locator('[data-row]').filter({ hasText: 'Pantry' });
  await pantryCard.waitFor(PATIENCE);
  const pantry = await pantryCard.getAttribute('data-row');
  assert.ok((await child(fleet, pantry))?.via?.length > 0, 'the kept room is a child of the space');

  // With the developer tools turned on, the space's menu opens its timeline.
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('settings') ?? '{}');
    localStorage.setItem('settings', JSON.stringify({ ...stored, developerTools: true }));
  });
  await page.reload();
  await browse.waitFor(PATIENCE);
  await button('Space options').click(PATIENCE);
  await menuItem('Event Timeline').click();
  await page.waitForURL(
    (url) => decodeURIComponent(url.toString()).includes(`${fleet}/${fleet}`),
    PATIENCE
  );
  await page.getByTestId('room-title').getByText('Fleet', { exact: true }).waitFor(PATIENCE);

  // A room in two spaces, opened from outside both, opens in the space it
  // most likely belongs to: the one that shares its prominent people.
  const raise = async (roomId, userId) => {
    const current = await me.get(`/rooms/${enc(roomId)}/state/m.room.power_levels/`);
    await me.setState(roomId, 'm.room.power_levels', '', {
      ...current,
      users: { ...current.users, [userId]: 100 },
    });
  };
  const alpha = await me.createRoom({
    name: 'Alpha',
    preset: 'public_chat',
    creation_content: SPACE,
  });
  const beta = await me.createRoom({
    name: 'Beta',
    preset: 'public_chat',
    creation_content: SPACE,
  });
  await raise(alpha, stranger.userId);
  await raise(beta, friend.userId);
  const dock = await friend.createRoom({ name: 'Dock', preset: 'public_chat' });
  const pier = await stranger.createRoom({ name: 'Pier', preset: 'public_chat' });
  await Promise.all(
    [alpha, beta].flatMap((space) =>
      [dock, pier].map((roomId) =>
        me.setState(space, 'm.space.child', roomId, { via: [me.server] })
      )
    )
  );
  await me.join(dock);
  await me.join(pier);
  const deck = await me.createRoom({ name: 'Deck', preset: 'private_chat' });
  await me.sendEvent(deck, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Dock and Pier',
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://matrix.to/#/${dock}">Dock</a> and <a href="https://matrix.to/#/${pier}">Pier</a>`,
  });
  const opensIn = async (roomId, spaceId) => {
    await page.goto(`${base}/#/home/${enc(deck)}/`);
    await page.locator(`button[data-id="${alpha}"]`).waitFor(PATIENCE);
    await page.locator(`button[data-id="${beta}"]`).waitFor(PATIENCE);
    await page.getByTestId('timeline').locator(`[data-mention-id="${roomId}"]`).click(PATIENCE);
    await page.waitForURL(
      (url) => decodeURIComponent(url.toString()).includes(`/${spaceId}/${roomId}`),
      PATIENCE
    );
  };
  // The rail has both spaces before the page knows what is in them.
  for (const space of [alpha, beta]) {
    await page.goto(`${base}/#/${enc(space)}/`);
    await page.waitForFunction(
      (addresses) => {
        const links = Array.from(document.querySelectorAll('[data-room-id] a[href]'), (link) =>
          decodeURIComponent(link.getAttribute('href') ?? '')
        );
        return addresses.every((address) => links.some((href) => href.includes(address)));
      },
      [dock, pier].map((roomId) => `/${space}/${roomId}`),
      PATIENCE
    );
  }
  await opensIn(dock, beta);
  await opensIn(pier, alpha);
  // Going somewhere else wins over the space still being looked up. Dock's
  // details are held back, so the lookup is still going when the user
  // leaves, and ends (on its time limit) after that.
  await page.goto(`${base}/#/home/${enc(deck)}/`);
  const dockLink = page.getByTestId('timeline').locator(`[data-mention-id="${dock}"]`);
  await dockLink.waitFor(PATIENCE);
  // Long enough for Dock's details from the visit above to be let go.
  await page.waitForTimeout(5000);
  await page.evaluate((roomId) => {
    // @ts-expect-error: the test's own control, set up above
    window.holdRoomDetails.add(roomId);
  }, dock);
  await dockLink.click();
  await page.evaluate(() => {
    window.location.hash = '#/home/notifications/';
  });
  await page.waitForTimeout(4000);
  await page.evaluate((roomId) => {
    // @ts-expect-error: the test's own control, set up above
    window.holdRoomDetails.delete(roomId);
  }, dock);
  assert.ok(
    page.url().includes('/home/notifications/'),
    `the newer navigation stays: ${page.url()}`
  );
  // The client unmounting and mounting again, as for another account, drops
  // the lookup, even back at the address it started from. A page outside the
  // client (one no route knows) unmounts it.
  await page.goto(`${base}/#/home/${enc(deck)}/`);
  await dockLink.waitFor(PATIENCE);
  await page.waitForTimeout(5000);
  await page.evaluate((roomId) => {
    // @ts-expect-error: the test's own control, set up above
    window.holdRoomDetails.add(roomId);
  }, dock);
  const startedAt = page.url();
  await dockLink.click();
  await page.evaluate(() => {
    window.location.hash = '#/unmounted/a/b/c/d/';
  });
  await page.getByText('Page not found').waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, new URL(startedAt).hash);
  await page.waitForTimeout(4000);
  await page.evaluate((roomId) => {
    // @ts-expect-error: the test's own control, set up above
    window.holdRoomDetails.delete(roomId);
  }, dock);
  assert.equal(page.url(), startedAt, 'a remounted client does not follow the old lookup');

  // A page of many rooms reads the details of its spaces, not of every
  // room it lists.
  const depot = await me.createRoom({
    name: 'Depot',
    preset: 'public_chat',
    creation_content: SPACE,
  });
  const crates = [];
  await Array.from({ length: 30 }).reduce(async (previous, _, index) => {
    await previous;
    const crate = await me.createRoom({ name: `Crate ${index}`, preset: 'public_chat' });
    crates.push(crate);
    await me.setState(depot, 'm.space.child', crate, { via: [me.server] });
  }, Promise.resolve());
  await page.goto(lobbyPath(depot));
  await eventually(async () => (await browse.locator('[data-row]').count()) === 30, PATIENCE);
  await page.waitForTimeout(1000);
  const detailStreams = await page.evaluate(
    (ids) =>
      // @ts-expect-error: the test's own record on the page
      Array.from(window.openStreams.values()).filter(
        (sub) => sub.stream === 'room' && ids.includes(sub.params?.roomId)
      ).length,
    crates
  );
  assert.equal(detailStreams, 0, 'no room on the page has its details open');

  // A space the account is not in opens on what it is, and is joined from
  // there onto its page.
  await page.goto(`${base}/#/${enc(harbor)}/`);
  await page.getByText('Berths for visitors').waitFor(PATIENCE);
  await page.getByText('Harbor', { exact: true }).first().waitFor(PATIENCE);
  await button('Join').click();
  await page.locator(`button[data-id="${harbor}"]`).waitFor(PATIENCE);
  await eventually(
    async () => (await stateOf(harbor, 'm.room.member', me.userId))?.membership === 'join',
    PATIENCE
  );
  await browse.waitFor(PATIENCE);
  await browse.getByRole('heading', { name: 'Harbor' }).waitFor(PATIENCE);
  await browse.getByText('Berths for visitors').waitFor(PATIENCE);

  assert.deepEqual(errors, []);
  return { browse: true, unjoined: true, bestParent: true, restricted: true };
};

try {
  const context = await browser.newContext();
  // The test homeserver is the app's only and default one.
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
  // Which streams the page has open, from what it tells the backend.
  await context.addInitScript(() => {
    const open = new Map();
    // @ts-expect-error: a test's own record on the page
    window.openStreams = open;
    // Rooms whose details are held back for a while when asked for: a
    // lookup that reads them takes that long.
    const hold = new Set();
    // @ts-expect-error: a test's own control on the page
    window.holdRoomDetails = hold;
    const held = new Map();
    // How many space links the homeserver is made to refuse, by sending
    // them to a room that does not exist, and whether room creation is held
    // back for a while.
    const controls = { refuseLinks: 0, holdCreate: false };
    // @ts-expect-error: a test's own control on the page
    window.spaceControls = controls;
    const watch = (proto) => {
      const send = proto.postMessage;
      // eslint-disable-next-line no-param-reassign, func-names
      proto.postMessage = function (sent, ...rest) {
        let message = sent;
        if (
          message?.t === 'req' &&
          message.method === 'room.setState' &&
          message.params?.type === 'm.space.child' &&
          controls.refuseLinks > 0
        ) {
          controls.refuseLinks -= 1;
          message = { ...message, params: { ...message.params, roomId: '!refused:invalid' } };
        }
        if (message?.t === 'req' && message.method === 'room.create' && controls.holdCreate) {
          setTimeout(() => send.call(this, message, ...rest), 3000);
          return undefined;
        }
        if (message?.t === 'sub') open.set(message.id, message);
        if (message?.t === 'unsub') open.delete(message.id);
        if (message?.t === 'sub' && message.stream === 'room' && hold.has(message.params?.roomId)) {
          held.set(
            message.id,
            setTimeout(() => {
              held.delete(message.id);
              send.call(this, message, ...rest);
            }, 8000)
          );
          return undefined;
        }
        if (message?.t === 'unsub' && held.has(message.id)) {
          clearTimeout(held.get(message.id));
          held.delete(message.id);
          return undefined;
        }
        return send.call(this, message, ...rest);
      };
    };
    watch(MessagePort.prototype);
    if (typeof Worker !== 'undefined') watch(Worker.prototype);
  });
  const page = await context.newPage();
  let outcome;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    outcome = await run(page);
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
  console.log(JSON.stringify({ browser: browserName, ...outcome }));
  await context.close();
} finally {
  await browser.close();
}
