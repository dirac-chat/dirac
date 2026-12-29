// The settings of rooms and spaces: what an account sets for itself there,
// what everyone gets, and what somebody without the right may only look at.
// By what the user sees and what the homeserver is asked and has afterwards,
// in a wide window, on a tablet and on a phone. PREFERENCES_ONLY and
// PREFERENCES_SHOTS as in `support/preferencesSuite.mjs`.
import assert from 'node:assert/strict';
import { pasted } from './support/pasted.mjs';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';
import { MIKA, preferencesSuite } from './support/preferencesSuite.mjs';
import { takeCut } from './support/takeCut.mjs';

const {
  asked,
  check,
  checkPage,
  chooseFiles,
  eventually,
  held,
  inWorld,
  open,
  run,
  unevenButtons,
} = await preferencesSuite('PREFERENCES_ROOMS');

const ASTRO = '!astro:harbor.example';
const FILM = '!film:harbor.example';
const SKY = '!sky:harbor.example';
const HARBOR = '!harbor:harbor.example';
const BRIEFS = '!briefs:lumen.example';
const STUDIO = '@m.arai:lumen.example';
const FINN = '@finn:harbor.example';
const DEVELOPER = { settings: { developerTools: true } };

/** The address of a page of a room's settings. */
const at = (room, page, more = '') =>
  `settings=${page}&settingsRoom=${encodeURIComponent(room)}${more}`;
/** What the homeserver has of a state event. */
const state = (page, room, type, key = '') =>
  page.evaluate(
    ([id, name, stateKey]) => window.preferences.world.rooms.state(id, name, stateKey) ?? null,
    [room, type, key]
  );
/** The state events the page set, by type. */
const setBy = async (page, type) =>
  (await asked(page, 'room.setState')).filter((one) => one.type === type);
/** The row whose name is given. */

/** Opens the menu of the button called `label` and chooses `name` in it. */
const pick = async ({ page, settings }, label, name) => {
  await settings.getByRole('button', { name: new RegExp(`^${label}: `) }).click();
  await page.getByRole('menuitemradio', { name }).click();
  await page.getByRole('menu').waitFor({ state: 'detached' });
};
const offered = async ({ page, settings }, label) => {
  await settings.getByRole('button', { name: new RegExp(`^${label}: `) }).click();
  const names = await page
    .getByRole('menuitemradio')
    .evaluateAll((all) => all.map((one) => one.innerText.split('\n')[0]));
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached' });
  return names;
};
const question = (page) => page.getByTestId('settings-question');
/** The requests of one method the page made of the homeserver. */
const requests = async (page, method) =>
  (await asked(page, 'raw.request')).filter((one) => one.method === method);

// The frame of them.

check('a room opens on its first page, a phone on its menu', async (view) => {
  const { settings, heading, phone, done } = await open(view, { at: at(ASTRO, 'menu') });
  const menu = settings.getByRole('navigation', { name: 'Settings of Astrophotography' });
  await menu.waitFor();
  assert.deepEqual(await menu.getByRole('button').allInnerTexts(), [
    'Notifications',
    'Media & Search',
    'Overview',
    'Access',
    'Members',
    'Permissions',
    'Emojis & Stickers',
    'Advanced',
  ]);
  if (phone) await menu.getByRole('button', { name: 'Overview' }).click();
  await heading('Overview').waitFor();
  await done();
});

check('a space has pages of its own, and one it has not is not an empty one', async (view) => {
  const { settings, heading, phone, done } = await open(view, {
    at: at(SKY, 'mine-notifications'),
  });
  const menu = settings.getByRole('navigation', { name: 'Settings of Night Sky' });
  await menu.getByRole('button', { name: 'Sidebar' }).waitFor();
  assert.equal(await menu.getByRole('button', { name: 'Notifications' }).count(), 0);
  if (!phone) await heading('Overview').waitFor();
  await done();
});

check('the settings of a room go when the account leaves it', async (view) => {
  const { page, settings, heading, done } = await open(view, { at: at(ASTRO, 'access') });
  await heading('Access').waitFor();
  await inWorld(page, 'world.rooms.leave(value)', ASTRO);
  await settings.waitFor({ state: 'detached' });
  await done();
});

check('without the right everything shows as words', async (view) => {
  const at_ = await open(view, { at: at(FILM, 'overview') });
  const { page, settings, done } = at_;
  const body = page.getByTestId('settings-page');
  await body.getByText('Only Moderators and above can change this.').waitFor();
  await body.getByText('Tuesdays at 8.', { exact: false }).waitFor();
  assert.equal(await body.getByRole('link').getAttribute('href'), 'https://film.example');
  assert.equal(await body.locator('button, input, textarea').count(), 0);
  const go = async (name) => {
    if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
    await settings.getByRole('button', { name, exact: true }).click();
  };
  await go('Access');
  await body.getByText('Anyone', { exact: true }).waitFor();
  await body.getByText('Yes', { exact: true }).waitFor();
  await body.getByText('#film:harbor.example').waitFor();
  assert.equal(await body.locator('button, input').count(), 0);
  await go('Permissions');
  await body.getByText('Write messages').waitFor();
  assert.equal(await body.locator('button, input').count(), 0);
  assert.deepEqual(await asked(page, 'room.setState'), []);
  await done();
});

check('a right that is lost turns the controls to words at once', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'overview') });
  const name = settings.getByRole('textbox', { name: 'Name of the room' });
  await name.waitFor();
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.power_levels', { users: { '@iris:harbor.example': 50 } })`,
    ASTRO
  );
  await name.waitFor({ state: 'detached' });
  await settings.getByText(/^Only .* can change this\.$/).waitFor();
  await done();
});

check('each part of a room needs its own right', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'overview') });
  const { page, settings, done } = at_;
  await settings.getByRole('textbox', { name: 'Name of the room' }).waitFor();
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.power_levels', {
       users: { '@mika:harbor.example': 50, '@iris:harbor.example': 100 },
       events: { 'm.room.name': 100, 'm.room.avatar': 100, 'm.room.power_levels': 100 },
     })`,
    ASTRO
  );
  await settings.getByRole('textbox', { name: 'Name of the room' }).waitFor({ state: 'detached' });
  assert.equal(await settings.getByRole('button', { name: /picture of the room$/ }).count(), 0);
  const topic = settings.getByRole('textbox', { name: 'Topic of the room' });
  await topic.fill('Allowed');
  await topic.press('Tab');
  await settings.getByRole('button', { name: 'Save' }).click();
  await eventually(async () => (await state(page, ASTRO, 'm.room.topic')).topic, 'Allowed');
  // The roles have a right of their own beside the permissions.
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Permissions', exact: true }).click();
  await settings.getByText('Write messages').waitFor();
  assert.equal(await settings.getByRole('button', { name: /^Ban: / }).count(), 0);
  await settings.getByRole('button', { name: 'Edit roles' }).click();
  await settings.getByRole('button', { name: 'Add a role' }).waitFor();
  await done();
});

check('a photo for a room or a role does not say where it was taken', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'overview') });
  // Without a type by its name nothing of it is drawn anew.
  const photo = { ...PLACED_PHOTO, mimeType: '' };
  await chooseFiles(
    page,
    settings.getByRole('button', { name: 'Change the picture of the room' }),
    photo
  );
  await takeCut(page);
  await settings.getByRole('button', { name: 'Remove the picture of the room' }).waitFor();
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Permissions', exact: true }).click();
  await settings.getByRole('button', { name: 'Edit roles' }).click();
  await settings.getByRole('button', { name: 'Name, color and icon of Moderator' }).click();
  await chooseFiles(
    page,
    settings.getByRole('button', { name: 'Upload a picture for Moderator' }),
    photo
  );
  await settings.getByRole('button', { name: 'Remove the icon of Moderator' }).waitFor();
  const told = await uploadsTell(page);
  assert.deepEqual(
    told.map(({ place }) => place),
    [false, false]
  );
  await done();
});

check('opening a page asks once for what it shows, and no more', async (view) => {
  const room = encodeURIComponent(ASTRO);
  const get = (path) => ['raw.request', { method: 'GET', path: `/_matrix/client/v3/${path}` }];
  const pages = {
    overview: [],
    access: [get(`directory/list/room/${room}`), get(`rooms/${room}/aliases`)],
    members: [],
    permissions: [],
    roles: [],
    emojis: [],
    // Which versions there are.
    advanced: [get('capabilities')],
    'mine-notifications': [],
    // Of the backend, not of the homeserver.
    'mine-media': [
      ['prefetch.state', {}],
      ['prefetch.roomChoice', { roomId: ASTRO }],
    ],
  };
  const { page, done } = await open(view, { at: at(ASTRO, 'overview') });
  let seen = 0;
  const got = {};
  for (const name of Object.keys(pages)) {
    await page.evaluate((to) => {
      window.location.hash = `#/home/!room:harbor.example?${to}`;
    }, at(ASTRO, name));
    // What it asks for comes in its own time, and nothing more after it.
    const wanted = seen + pages[name].length;
    await page
      .waitForFunction((count) => window.mockBackend.calls().length >= count, wanted)
      .catch(() => {});
    await page.waitForTimeout(250);
    const all = await page.evaluate(() =>
      window.mockBackend.calls().map(({ method, params }) => [method, params])
    );
    got[name] = all.slice(seen);
    seen = all.length;
  }
  assert.deepEqual(got, pages);
  await done();
});

// Overview.

check('Overview: a name or a topic on its way can not be typed over', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'access') });
  await settings.getByRole('heading', { level: 1, name: 'Access', exact: true }).waitFor();
  const types = ['m.room.name', 'm.room.topic'];
  await inWorld(page, 'value.forEach((type) => world.rooms.delayState(type))', types);
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Overview', exact: true }).click();
  const name = settings.getByRole('textbox', { name: 'Name of the room' });
  const topic = settings.getByRole('textbox', { name: 'Topic of the room' });
  await topic.waitFor();
  assert.deepEqual([await name.isEditable(), await topic.isEditable()], [false, false]);
  // It does not say that there is none.
  assert.equal(await topic.getAttribute('placeholder'), null);
  await topic.click();
  await page.keyboard.type('Lost');
  await inWorld(page, 'value.forEach((type) => world.rooms.arriveState(type))', types);
  await eventually(() => topic.inputValue(), 'Clear skies, long exposures');
  await topic.fill('Clouds');
  assert.equal(await topic.inputValue(), 'Clouds');
  assert.equal(await name.isEditable(), true);
  await done();
});

check('Overview: the name and the topic are kept as they are typed', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'overview') });
  const name = settings.getByRole('textbox', { name: 'Name of the room' });
  await eventually(() => name.inputValue(), 'Astrophotography');
  // Somebody else's change shows in a field nobody typed in.
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.name', { name: 'Star photos', 'org.example.kept': 1 })`,
    ASTRO
  );
  await eventually(() => name.inputValue(), 'Star photos');
  await name.fill('  Night photos ');
  await name.press('Enter');
  await eventually(() => state(page, ASTRO, 'm.room.name'), {
    name: 'Night photos',
    'org.example.kept': 1,
  });
  await settings.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });

  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.topic', { topic: 'Old', 'm.topic': { 'm.text': [] }, more: 2 })`,
    ASTRO
  );
  const topic = settings.getByRole('textbox', { name: 'Topic of the room' });
  await eventually(() => topic.inputValue(), 'Old');
  await topic.fill('One line');
  await topic.press('Enter');
  await topic.pressSequentially('and another');
  await settings.getByRole('button', { name: 'Save' }).click();
  await eventually(() => state(page, ASTRO, 'm.room.topic'), {
    topic: 'One line\nand another',
    more: 2,
  });
  await topic.fill('');
  await settings.getByRole('button', { name: 'Save' }).click();
  await eventually(() => state(page, ASTRO, 'm.room.topic'), { topic: '', more: 2 });
  await done();
});

check('Overview: a refusal is said, and what was typed stays', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'overview') });
  await inWorld(page, `world.refuse('room.setState', 'You do not have permission')`);
  const name = settings.getByRole('textbox', { name: 'Name of the room' });
  await eventually(() => name.inputValue(), 'Astrophotography');
  await name.fill('Mine');
  await name.press('Enter');
  await settings.getByRole('alert').getByText('You do not have permission').waitFor();
  assert.equal(await name.inputValue(), 'Mine');
  await name.press('Escape');
  assert.equal(await name.inputValue(), 'Mine');
  await settings.getByRole('button', { name: 'Name of the room: undo what you typed' }).click();
  await eventually(() => name.inputValue(), 'Astrophotography');
  assert.equal(await settings.count(), 1);
  await done();
});

check('Overview: a field shows the name someone else gives, and Escape leaves', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'overview') });
  const name = settings.getByRole('textbox', { name: 'Name of the room' });
  const save = settings.getByRole('button', { name: 'Save' });
  await eventually(() => name.inputValue(), 'Astrophotography');
  await name.fill('Mine');
  await name.press('Enter');
  await save.waitFor({ state: 'detached' });
  await inWorld(page, `world.rooms.set(value, 'm.room.name', { name: 'Theirs' })`, ASTRO);
  await eventually(() => name.inputValue(), 'Theirs');
  assert.equal(await save.count(), 0);
  await name.click();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'detached' });
  await done();
});

check('Overview: another picture, and none', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'overview') });
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.avatar', {
      url: 'mxc://harbor.example/old', info: { w: 9 }, 'org.example.frame': 'round',
    })`,
    ASTRO
  );
  await chooseFiles(
    page,
    settings.getByRole('button', { name: 'Change the picture of the room' }),
    'tests/fixtures/pack-media/small.png'
  );
  await takeCut(page);
  // The size was the old picture's.
  await eventually(() => state(page, ASTRO, 'm.room.avatar'), {
    url: 'mxc://harbor.example/new-picture',
    'org.example.frame': 'round',
  });
  const remove = settings.getByRole('button', { name: 'Remove the picture of the room' });
  await remove.click();
  await eventually(() => state(page, ASTRO, 'm.room.avatar'), { 'org.example.frame': 'round' });
  await remove.waitFor({ state: 'detached' });
  await done();
});

// Access.

const RULES = 'm.room.join_rules';
const TICKET = { type: 'org.example.ticket', price: 3 };
const member = (room) => ({ type: 'm.room_membership', room_id: room });

check('Access: who can join, by what the room and its spaces are', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  assert.deepEqual(await offered(at_, 'Who can join'), [
    'Invited people',
    'Members of Night Sky',
    'With approval or space membership',
    'Anyone can ask to join',
    'Anyone',
  ]);
  // What other apps let in stays.
  await pick(at_, 'Who can join', /^With approval or space membership/);
  await eventually(() => state(page, ASTRO, RULES), {
    join_rule: 'knock_restricted',
    allow: [member(SKY), TICKET],
  });
  await pick(at_, 'Who can join', /^Invited people/);
  await eventually(async () => (await state(page, ASTRO, RULES)).join_rule, 'invite');
  await pick(at_, 'Who can join', /^Members of Night Sky$/);
  await eventually(() => state(page, ASTRO, RULES), {
    join_rule: 'restricted',
    allow: [member(SKY)],
  });
  await settings.getByRole('button', { name: 'Who can join: Members of Night Sky' }).waitFor();
  await done();
});

check('Access: a space that lists the room no more lets nobody in', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  await pick(at_, 'Who can join', /^Invited people/);
  await eventually(async () => (await state(page, ASTRO, RULES)).join_rule, 'invite');
  const writes = (await setBy(page, RULES)).length;
  // Taken out of the space a moment ago: the page has not heard of it.
  await inWorld(page, `world.rooms.set(value[0], 'm.space.child', {}, value[1], true)`, [
    SKY,
    ASTRO,
  ]);
  await pick(at_, 'Who can join', /^Members of Night Sky$/);
  await settings
    .getByRole('alert')
    .getByText('No eligible space lists this room.', { exact: false })
    .waitFor();
  await settings.getByRole('button', { name: 'Who can join: Invited people' }).waitFor();
  assert.equal((await setBy(page, RULES)).length, writes, 'nothing is written');
  await done();
});

check('Access: nothing is written over a rule that could not be read', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  await settings.getByText(MAIN).waitFor();
  await inWorld(page, `world.refuse('raw.request', 'The homeserver is away')`);
  await pick(at_, 'Who can join', /^Anyone$/);
  await settings.getByRole('alert').getByText('The homeserver is away').waitFor();
  await settings.getByRole('button', { name: 'Who can join: Members of Night Sky' }).waitFor();
  assert.deepEqual(await setBy(page, RULES), []);
  await done();
});

check('Access: another space of the room is let in by a press', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  await inWorld(
    page,
    `const [room, space] = value;
     world.rooms.set(space, 'm.space.child', { via: ['harbor.example'] }, room);
     world.rooms.set(room, 'm.space.parent', { via: ['harbor.example'] }, space);`,
    [ASTRO, HARBOR]
  );
  await settings.getByText('Members of Harbor need an invite').waitFor();
  await settings.getByRole('button', { name: 'Allow members to join' }).click();
  await eventually(() => state(page, ASTRO, RULES), {
    join_rule: 'restricted',
    allow: [member(SKY), TICKET, member(HARBOR)],
  });
  await settings
    .getByRole('button', { name: 'Who can join: Members of Night Sky and Harbor' })
    .waitFor();
  await done();
});

check('Access: an old room offers what its version knows', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.create', { room_version: '7', creators: [] });
     world.rooms.set(value, 'm.room.join_rules', { join_rule: 'org.example.riddle' });`,
    ASTRO
  );
  await settings.getByRole('button', { name: 'Who can join: Unsupported access rule' }).waitFor();
  assert.deepEqual(await offered(at_, 'Who can join'), [
    'Invited people',
    'Anyone can ask to join',
    'Anyone',
  ]);
  await done();
});

check('Access: a room for invited people can be taken out of the directory', async (view) => {
  const { page, settings, done } = await open(view, {
    at: at(ASTRO, 'access'),
    before: () => {
      const wait = setInterval(() => {
        const world = window.preferences?.world;
        if (!world) return;
        clearInterval(wait);
        world.rooms.list('!astro:harbor.example', true);
        world.rooms.set('!astro:harbor.example', 'm.room.join_rules', { join_rule: 'invite' });
      });
    },
  });
  const listed = settings.getByRole('switch', { name: 'Listed in the public directory' });
  await eventually(() => listed.getAttribute('aria-checked'), 'true');
  await listed.click();
  await eventually(
    () => page.evaluate((id) => window.preferences.world.rooms.isListed(id), ASTRO),
    false
  );
  await eventually(() => listed.isDisabled(), true);
  await settings.getByText('Only a room that anyone can join', { exact: false }).waitFor();
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.join_rules', { join_rule: 'public' })`,
    ASTRO
  );
  await eventually(() => listed.isDisabled(), false);
  await listed.click();
  await eventually(
    () => page.evaluate((id) => window.preferences.world.rooms.isListed(id), ASTRO),
    true
  );
  await done();
});

check('Access: older messages', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  const TYPE = 'm.room.history_visibility';
  const OLDER = 'Who can read older messages';
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.history_visibility', { history_visibility: 'invited', x: 1 })`,
    ASTRO
  );
  await settings.getByRole('button', { name: `${OLDER}: Members, since invitation` }).waitFor();
  await pick(at_, OLDER, 'Members, since joining');
  await eventually(() => state(page, ASTRO, TYPE), { history_visibility: 'joined', x: 1 });
  // The same once more is nothing new.
  await pick(at_, OLDER, 'Members, since joining');
  assert.equal((await setBy(page, TYPE)).length, 1);
  await done();
});

check('Access: encryption is asked about, in the account the room is of', async (view) => {
  const { page, settings, done } = await open(view, {
    at: at(BRIEFS, 'access', `&settingsAccount=${encodeURIComponent(STUDIO)}`),
  });
  const encryption = settings.getByRole('switch', { name: 'Encryption' });
  await encryption.click();
  await question(page).getByText('It cannot be turned off again.', { exact: false }).waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await question(page).getByRole('button', { name: 'Cancel' }).click();
  await question(page).waitFor({ state: 'detached' });
  assert.deepEqual(await setBy(page, 'm.room.encryption'), []);
  await encryption.click();
  await question(page).getByRole('button', { name: 'Turn on encryption' }).click();
  await question(page).waitFor({ state: 'detached' });
  await settings.getByText('It cannot be turned off.').waitFor();
  assert.deepEqual(await state(page, BRIEFS, 'm.room.encryption'), {
    algorithm: 'm.megolm.v1.aes-sha2',
  });
  const by = await page.evaluate(() =>
    window.mockBackend
      .calls()
      .filter((call) => call.method === 'room.setState')
      .map((call) => call.account)
  );
  assert.deepEqual(by, [STUDIO]);
  await done();
});

const ALIAS = 'm.room.canonical_alias';
const MAIN = '#astrophotography:harbor.example';
const SHORT = '#astro:harbor.example';
const STARS = '#stars:harbor.example';
const more = async ({ page, settings }, alias, name) => {
  await settings.getByRole('button', { name: `More for ${alias}` }).click();
  await page.getByRole('menuitem', { name }).click();
};

check('Access: which address is the main one, and which show', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  await settings.getByRole('button', { name: `Make ${STARS} the main address` }).click();
  await eventually(() => state(page, ASTRO, ALIAS), {
    alias: STARS,
    alt_aliases: [MAIN, SHORT],
    'org.example.note': 'kept',
  });
  // The main one goes from the room when it is not to show.
  await more(at_, STARS, 'Stop showing it');
  await eventually(() => state(page, ASTRO, ALIAS), {
    alt_aliases: [MAIN, SHORT],
    'org.example.note': 'kept',
  });
  await more(at_, STARS, 'Show it to everyone');
  await eventually(async () => (await state(page, ASTRO, ALIAS)).alt_aliases, [MAIN, SHORT, STARS]);
  await done();
});

check('Access: an address is deleted once asked, from the room first', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'access') });
  const { page, settings, done } = at_;
  await more(at_, MAIN, 'Delete…');
  await question(page).getByText(`Links with ${MAIN} stop working`, { exact: false }).waitFor();
  await question(page).getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(await requests(page, 'DELETE'), []);
  await more(at_, MAIN, 'Delete…');
  await question(page).getByRole('button', { name: 'Delete address' }).click();
  await settings.getByText(MAIN).waitFor({ state: 'detached' });
  assert.deepEqual(await state(page, ASTRO, ALIAS), {
    alt_aliases: [SHORT],
    'org.example.note': 'kept',
  });
  const order = await page.evaluate(() =>
    window.mockBackend
      .calls()
      .filter(({ method, params }) =>
        [method, Object(params).method].some((one) => one === 'room.setState' || one === 'DELETE')
      )
      .map(({ method }) => method)
  );
  assert.deepEqual(order, ['room.setState', 'raw.request']);
  await done();
});

check('Access: an address is added by its name alone', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'access') });
  await settings.getByRole('button', { name: 'Add an address' }).click();
  const field = settings.getByRole('textbox', { name: 'New address, before :harbor.example' });
  await field.press('Enter');
  await settings.getByRole('alert').getByText('Type a name for it first.').waitFor();
  await field.fill('#sky:elsewhere.example');
  await field.press('Enter');
  await settings
    .getByRole('alert')
    .getByText('ends with :harbor.example', { exact: false })
    .waitFor();
  await field.fill('film');
  await field.press('Enter');
  await settings.getByRole('alert').getByText('#film:harbor.example is in use already.').waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await field.fill(' #long exposures:harbor.example ');
  await field.press('Enter');
  await field.waitFor({ state: 'detached' });
  await settings.getByText('#long-exposures:harbor.example').waitFor();
  await eventually(
    () => page.evaluate((id) => window.preferences.world.rooms.aliases(id).slice(-1), ASTRO),
    ['#long-exposures:harbor.example']
  );
  await done();
});

// Members.

const sections = (settings) =>
  settings.locator('section').evaluateAll((all) =>
    all.map((one) => {
      // The name is the line above the ID; the one before it may be a face without a picture.
      const names = [...one.querySelectorAll('button')].map((row) => {
        const lines = row.innerText.split('\n').filter(Boolean);
        return lines[lines.findIndex((line) => /^@.+:/.test(line)) - 1];
      });
      return `${one.querySelector('h2').innerText}: ${names.join(', ')}`;
    })
  );

check('Members: by role, by who they are, and in the order chosen', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'members') });
  const { page, settings, kept, done } = at_;
  await settings.getByText('48 in all').waitFor();
  assert.deepEqual(await sections(settings), [
    'Founders: Finn',
    'Admins: Mika Arai',
    'Moderators: Iris Vale, Nova',
    'Members: Ada, Jun Park, Tomas Rey',
  ]);
  await pick(at_, 'Order', 'Z to A');
  await eventually(
    async () => (await sections(settings)).slice(2),
    ['Moderators: Nova, Iris Vale', 'Members: Tomas Rey, Jun Park, Ada']
  );
  assert.equal((await kept()).memberSortFilterIndex, 1);
  await pick(at_, 'Show', 'Invited');
  await eventually(() => sections(settings), ['Invited: Wren']);
  await pick(at_, 'Show', 'Kicked');
  await eventually(() => sections(settings), ['Kicked: loud']);
  await pick(at_, 'Show', 'Banned');
  await eventually(() => sections(settings), ['Banned: gale']);
  await pick(at_, 'Show', 'Left');
  await eventually(() => sections(settings), ['Left: Old friend']);
  await pick(at_, 'Show', 'Joined');

  const find = settings.getByRole('textbox', { name: 'Find a member' });
  await find.fill('iRis');
  await eventually(() => sections(settings), ['Moderators: Iris Vale']);
  await find.fill(':lumen');
  await eventually(() => sections(settings), ['Members: Jun Park, Ada']);
  await find.fill('nobody');
  await settings.getByText('Nobody is called that.').waitFor();
  await find.press('Escape');
  await eventually(async () => (await sections(settings)).length, 4);
  assert.deepEqual(await asked(page, 'room.setState'), []);
  await done();
});

check('Members: who left could not be loaded, and is once more', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'members') });
  const { page, settings } = at_;
  await settings.getByText('48 in all').waitFor();
  await inWorld(page, `world.refuse('room.loadDeparted', 'The homeserver is away')`);
  await pick(at_, 'Show', 'Left');
  const failed = settings.getByText('Could not load more');
  await failed.waitFor();
  await eventually(() => sections(settings), ['Left: Old friend', 'Everyone else: ']);
  await inWorld(page, `world.heal()`);
  await settings.getByRole('button', { name: 'Try again' }).click();
  await failed.waitFor({ state: 'detached' });
  await eventually(() => sections(settings), ['Left: Old friend']);
});

check('Members: a press opens the profile, and Escape closes that alone', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'members') });
  await inWorld(
    page,
    `const [room, nova] = value;
     world.backend.handle('user.rooms', () => ({ shared: [] }));
     world.backend.value('userVerification', { userId: nova }, null);
     world.backend.value('replacedPeople', { roomId: room }, []);
     world.backend.value('heldHistory', { roomId: room }, []);
     world.backend.keyed('presence', { users: [nova] }, []);`,
    [ASTRO, '@nova:sky.example']
  );
  const nova = settings.getByRole('button', { name: /^Nova/ });
  await nova.click();
  const profile = page.getByTestId('user-profile');
  await profile.getByRole('heading', { name: 'Nova' }).waitFor();
  if (view === 'phone') await page.goBack();
  else await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached' });
  assert.equal(await settings.isVisible(), true);
  await nova.waitFor();
  await done();
});

check('Members: a card opened here acts as the account whose settings these are', async (view) => {
  const { page, settings, heading, address, done } = await open(view, {
    at: at(BRIEFS, 'members', `&settingsAccount=${encodeURIComponent(STUDIO)}`),
  });
  await inWorld(
    page,
    `const [room, who, nova] = value;
     world.rooms.arrive(room, [{ userId: nova, displayName: 'Nova' }]);
     world.backend.handle('user.rooms', () => ({ shared: [] }));
     world.backend.value('userVerification', { userId: nova }, null, who);
     world.backend.value('replacedPeople', { roomId: room }, [], who);
     world.backend.value('heldHistory', { roomId: room }, [], who);
     world.backend.keyed('presence', { users: [nova] }, [], who);`,
    [BRIEFS, STUDIO, '@nova:sky.example']
  );
  await settings.getByRole('button', { name: /^Nova/ }).click();
  const card = page.getByTestId('user-profile');
  await card.getByRole('img', { name: /^Account: / }).waitFor();
  const choose = async (name) => {
    await card.getByRole('button', { name: 'More about Nova' }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  await choose('Hide media');
  await eventually(
    async () => (await held(page, 'chat.dirac.hidden_media', STUDIO))?.user_ids,
    ['@nova:sky.example']
  );
  await choose('Block');
  await eventually(
    () =>
      page.evaluate(() =>
        window.mockBackend
          .calls()
          .filter((call) => call.method === 'user.ignore')
          .map((call) => call.account)
      ),
    [STUDIO]
  );
  await choose('Permissions');
  await card.waitFor({ state: 'detached' });
  await heading('Permissions').waitFor();
  const now = new URLSearchParams(await address());
  assert.equal(now.get('settingsRoom'), BRIEFS);
  assert.equal(now.get('settingsAccount'), STUDIO);
  await done();
});

check('Members: a long list grows as one goes down it, and more are said to come', async (view) => {
  const { page, settings, done } = await open(view, { at: at(FILM, 'members') });
  await inWorld(
    page,
    `const all = Array.from({ length: value }, (_, index) => ({
       userId: '@p' + index + ':sky.example',
       displayName: 'Person ' + String(index).padStart(3, '0'),
     }));
     world.rooms.arrive('!film:harbor.example', all);`,
    350
  );
  const rows = settings.locator('section button');
  await settings.getByText('Person 000').waitFor();
  const first = await rows.count();
  assert.ok(first >= 100 && first <= 200, `${first} rows at first`);
  await page.evaluate(() => {
    document.querySelector('section button').dataset.same = 'yes';
  });
  const scroller = page.getByTestId('settings-page');
  await eventually(async () => {
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    return rows.count();
  }, 353);
  assert.equal(await rows.first().getAttribute('data-same'), 'yes');
  await inWorld(page, `world.rooms.pending('!film:harbor.example')`);
  await settings.getByText('Loading more members…').waitFor();
  assert.equal(await rows.count(), 353);
  await done();
});

// Permissions.

const LEVELS = 'm.room.power_levels';
const bar = (settings) => settings.getByRole('region', { name: 'Changes not saved yet' });

check('Permissions: only what was chosen goes onto what the room has then', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'permissions') });
  const { page, settings, done } = at_;
  await settings.getByText('44 people').waitFor();
  const before = await state(page, ASTRO, LEVELS);
  // Nobody gives more than they have, and what is above them they only see.
  assert.deepEqual(await offered(at_, 'Pin messages'), [
    'Admins',
    'Curator',
    'Moderators',
    'Member 25',
    'Everyone',
  ]);
  assert.equal(await settings.getByRole('button', { name: /^Upgrade the room/ }).count(), 0);

  await pick(at_, 'Pin messages', 'Everyone');
  await settings.getByText('Was Moderators.').waitFor();
  await pick(at_, 'Invite', 'Moderators');
  // Back to what it was is no change.
  await pick(at_, 'Ban', 'Admins');
  await pick(at_, 'Ban', 'Moderators');
  assert.deepEqual(await setBy(page, LEVELS), []);

  // Another admin tightens something, and this page has not heard of it.
  await inWorld(
    page,
    `const now = structuredClone(world.rooms.state(value, 'm.room.power_levels'));
     now.redact = 100;
     now.events['m.reaction'] = 50;
     world.rooms.set(value, 'm.room.power_levels', now, '', true);`,
    ASTRO
  );
  await bar(settings).getByRole('button', { name: 'Apply' }).click();
  await bar(settings).waitFor({ state: 'detached' });
  await eventually(() => state(page, ASTRO, LEVELS), {
    ...before,
    redact: 100,
    invite: 50,
    events: { ...before.events, 'm.reaction': 50, 'm.room.pinned_events': 0 },
  });
  assert.equal((await setBy(page, LEVELS)).length, 1);
  await settings.getByRole('button', { name: 'Pin messages: Everyone' }).waitFor();
  await done();
});

check('Permissions: a line for several shows them until they are one', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'permissions') });
  const { page, settings, done } = at_;
  await inWorld(
    page,
    `const now = structuredClone(world.rooms.state(value, 'm.room.power_levels'));
     now.events['m.room.topic'] = 0;
     world.rooms.set(value, 'm.room.power_levels', now);`,
    ASTRO
  );
  await settings
    .getByRole('button', { name: 'Change picture, name and topic: Everyone, Moderators' })
    .waitFor();
  await pick(at_, 'Change picture, name and topic', 'Admins');
  await settings.getByText('Was Everyone and Moderators.').waitFor();
  await bar(settings).getByRole('button', { name: 'Apply' }).click();
  await eventually(async () => {
    const { events } = await state(page, ASTRO, LEVELS);
    return ['avatar', 'name', 'topic'].map((one) => events[`m.room.${one}`]);
  }, [100, 100, 100]);
  await done();
});

check('Permissions: giving them up oneself is asked about', async (view) => {
  const at_ = await open(view, { at: at(SKY, 'permissions') });
  const { page, settings, done } = at_;
  // Somebody of a higher level is there, and so is their level.
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.power_levels', {
       users: { '@mika:harbor.example': 50, '@nova:sky.example': 100 },
     })`,
    SKY
  );
  await settings.getByRole('button', { name: 'Change permissions: Moderators' }).waitFor();
  assert.deepEqual(await offered(at_, 'Change permissions'), ['Moderators', 'Everyone']);
  // Those who start as something else are at once above or below.
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.power_levels', { users_default: 50, state_default: 50 })`,
    SKY
  );
  await pick(at_, 'They start as', 'Members');
  await bar(settings).getByRole('button', { name: 'Apply' }).click();
  await question(page)
    .getByText(
      'You won’t be able to change permissions. Only someone with a higher role can give you that access back.'
    )
    .waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await question(page).getByRole('button', { name: 'Cancel' }).click();
  await question(page).waitFor({ state: 'detached' });
  assert.deepEqual(await setBy(page, LEVELS), []);
  await bar(settings).getByRole('button', { name: 'Apply' }).click();
  await question(page).getByRole('button', { name: 'Apply anyway' }).click();
  await question(page).waitFor({ state: 'detached' });
  assert.deepEqual(await state(page, SKY, LEVELS), { users_default: 0, state_default: 50 });
  await done();
});

check('Permissions: a refusal says why, and the choices wait', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'permissions') });
  const { page, settings, heading, done } = at_;
  await pick(at_, 'Ban', 'Admins');
  await inWorld(page, `world.refuse('room.setState', 'You may not set this level')`);
  await bar(settings).getByRole('button', { name: 'Apply' }).click();
  await bar(settings).getByRole('alert').getByText('You may not set this level').waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  // They are there again after another page.
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Overview', exact: true }).click();
  await heading('Overview').waitFor();
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Permissions', exact: true }).click();
  await settings.getByRole('button', { name: 'Ban: Admins' }).waitFor();
  await bar(settings).getByRole('button', { name: 'Discard' }).click();
  await settings.getByRole('button', { name: 'Ban: Moderators' }).waitFor();
  await bar(settings).waitFor({ state: 'detached' });
  await done();
});

check('Permissions: nothing is changed that could not be read', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'permissions') });
  const { page, settings, done } = at_;
  await pick(at_, 'Ban', 'Admins');
  const apply = bar(settings).getByRole('button', { name: 'Apply' });
  // An answer that is no event at all is not one without anything in it.
  await inWorld(page, `world.rooms.garbled = true`);
  await apply.click();
  await bar(settings)
    .getByRole('alert')
    .getByText(/^Couldn’t read the current settings\. Nothing changed\. /)
    .waitFor();
  assert.deepEqual(await setBy(page, LEVELS), []);
  await inWorld(page, `world.rooms.garbled = false`);
  await apply.click();
  await bar(settings).waitFor({ state: 'detached' });
  assert.equal((await state(page, ASTRO, LEVELS)).ban, 100);
  await done();
});

// Roles.

const TAGS = 'in.cinny.room.power_level_tags';

check('Roles: names, colors and icons, and nothing else of the event', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'permissions') });
  const { page, settings, heading, done } = at_;
  const before = await state(page, ASTRO, TAGS);
  // Its other pack has entries of a wrong shape, which the emoji board is not asked about here.
  await inWorld(page, `world.rooms.set(value, 'im.ponies.room_emotes', {}, 'odd')`, ASTRO);
  await settings.getByRole('button', { name: 'Edit roles' }).click();
  await heading('Roles').waitFor();
  const edit = (name) => settings.getByRole('button', { name: `Name, color and icon of ${name}` });
  await edit('Curator').click();
  await settings.getByRole('textbox', { name: 'Name of level 75' }).fill(' Keeper ');
  await settings.getByRole('button', { name: 'Color of Keeper' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.keyboard.press('Escape');
  await settings.getByRole('button', { name: 'Remove the icon of Keeper' }).click();
  await chooseFiles(
    page,
    settings.getByRole('button', { name: 'Upload a picture for Keeper' }),
    'tests/fixtures/pack-media/small.png'
  );
  await settings.getByRole('button', { name: 'Remove the icon of Keeper' }).waitFor();
  assert.deepEqual(await unevenButtons(page), []);

  await settings.getByRole('button', { name: 'Add a role' }).click();
  const level = settings.getByRole('textbox', { name: 'Level of the new role' });
  for (const [typed, why] of [
    ['many', 'The level is a whole number.'],
    ['75', 'There is a role with level 75 already.'],
  ]) {
    await level.fill(typed);
    await level.press('Enter');
    await settings.getByRole('alert').getByText(why).waitFor();
  }
  await level.fill('30');
  await level.press('Enter');
  await bar(settings).getByText('A role needs a name first.').waitFor();
  await settings.getByRole('textbox', { name: 'Name of level 30' }).fill('Bots');
  await settings.getByRole('button', { name: 'Choose an emoji for Bots' }).click();
  await page
    .getByRole('button', { name: /^grinning face emoji$/i })
    .first()
    .click();

  await bar(settings).getByRole('button', { name: 'Save' }).click();
  await bar(settings).waitFor({ state: 'detached' });
  await eventually(() => state(page, ASTRO, TAGS), {
    ...before,
    75: { name: 'Keeper', since: 'spring', icon: { key: 'mxc://harbor.example/new-picture' } },
    30: { name: 'Bots', icon: { key: '😀' } },
  });
  // What is in use has to stay; the new one can go again.
  assert.equal(await settings.getByRole('button', { name: /^Delete / }).count(), 1);
  await settings.getByRole('button', { name: 'Delete Bots' }).click();
  await settings.getByText('Level 30, marked for removal').waitFor();
  await settings.getByRole('button', { name: 'Keep Bots' }).click();
  await bar(settings).waitFor({ state: 'detached' });
  await settings.getByRole('button', { name: 'Delete Bots' }).click();
  await bar(settings).getByRole('button', { name: 'Save' }).click();
  await eventually(
    async () => Object.keys(await state(page, ASTRO, TAGS)).sort(),
    ['100', '20', '50', '75', 'word']
  );
  await settings.getByRole('button', { name: 'Back to Permissions' }).click();
  await settings.getByRole('button', { name: /^Ban: / }).waitFor();
  await done();
});

check('Roles: a color is chosen in a box of its own', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'roles') });
  const { page, settings, done } = at_;
  await settings.getByRole('button', { name: 'Name, color and icon of Curator' }).click();
  const color = settings.getByRole('button', {
    name: 'Color of Curator',
    // On a phone the box is a sheet over the settings.
    includeHidden: true,
  });
  const field = page.getByRole('slider', { name: 'Color' });
  const before = await color.innerText();
  const closed = async (how) => {
    await how();
    await field.waitFor({ state: 'detached' });
    assert.equal(await settings.isVisible(), true);
  };
  await color.click();
  await field.waitFor();
  assert.equal(await color.getAttribute('aria-expanded'), 'true');
  // It stays while one tries colors, and the role takes each at once.
  const box = await field.boundingBox();
  await field.click({ position: { x: box.width * 0.8, y: box.height * 0.2 } });
  await eventually(async () => (await color.innerText()) !== before, true);
  const first = await color.innerText();
  assert.match(first, /^#[0-9a-f]{6}$/i);
  await field.click({ position: { x: box.width * 0.3, y: box.height * 0.7 } });
  await eventually(async () => (await color.innerText()) !== first, true);
  assert.equal(await field.isVisible(), true);
  await closed(() => page.keyboard.press('Escape'));
  assert.equal(await color.getAttribute('aria-expanded'), 'false');
  await color.click();
  await field.waitFor();
  // Taken away, the color is, and so is the way to take it away.
  const remove = page.getByRole('button', { name: 'Remove', exact: true });
  await remove.click();
  await eventually(() => color.innerText(), 'Choose');
  await remove.waitFor({ state: 'detached' });
  await closed(() => page.mouse.click(4, 4));
  await done();
});

check('Roles: the box of a color stays as the window passes the width of a phone', async (view) => {
  const at_ = await open(view, { at: at(ASTRO, 'roles') });
  const { page, settings, done } = at_;
  const first = page.viewportSize();
  const then = view === 'phone' ? { width: 1200, height: 900 } : { width: 700, height: 900 };
  await settings.getByRole('button', { name: 'Name, color and icon of Curator' }).click();
  const color = settings.getByRole('button', { name: 'Color of Curator', includeHidden: true });
  const field = page.getByRole('slider', { name: 'Color' });
  await color.click();
  await field.waitFor();
  const { width, height } = await field.boundingBox();
  await field.click({ position: { x: width * 0.8, y: height * 0.2 } });
  const chosen = await color.innerText();
  for (const size of [then, first]) {
    await page.setViewportSize(size);
    await page.waitForTimeout(600);
    assert.equal(await field.isVisible(), true, `${size.width} px`);
    assert.equal(await color.innerText(), chosen);
    assert.equal(await color.getAttribute('aria-expanded'), 'true');
  }
  await page.keyboard.press('Escape');
  await field.waitFor({ state: 'detached' });
  assert.equal(await settings.isVisible(), true);
  await done();
});

// Emojis & Stickers.

const PACK = 'im.ponies.room_emotes';

check('Emojis of a room: a pack is made, changed and deleted', async (view) => {
  const { page, settings, heading, address, done } = await open(view, { at: at(ASTRO, 'emojis') });
  // Another pack had this name once, and is gone.
  await inWorld(page, `world.rooms.set(value, 'im.ponies.room_emotes', {}, 'Deep-sky')`, ASTRO);
  await settings.getByRole('heading', { name: 'Sky watchers' }).waitFor();
  assert.equal(await settings.getByRole('heading', { name: 'Deep-sky' }).count(), 0);
  const name = settings.getByRole('textbox', { name: 'Name of the new pack' });
  await name.press('Enter');
  await settings.getByRole('alert').getByText('A pack needs a name.').waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await name.fill(' Deep sky ');
  await name.press('Enter');
  await eventually(() => state(page, ASTRO, PACK, 'Deep-sky1'), {
    pack: { display_name: 'Deep sky' },
  });
  assert.deepEqual(await state(page, ASTRO, PACK, 'Deep-sky'), {});

  // Its own page is open, with the way back.
  await settings.getByRole('button', { name: 'Back to Emojis & Stickers' }).waitFor();
  assert.match(await address(), /settingsPack=Deep-sky1/);
  await chooseFiles(
    page,
    settings.getByRole('button', { name: 'Add pictures' }),
    'tests/fixtures/pack-media/small.png'
  );
  await settings.getByText(':small:').waitFor();
  await settings.getByRole('textbox', { name: 'Credits' }).fill('Mika');
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await eventually(async () => {
    const { pack, images = {} } = await state(page, ASTRO, PACK, 'Deep-sky1');
    return [pack, Object.keys(images)];
  }, [{ display_name: 'Deep sky', attribution: 'Mika' }, ['small']]);

  await settings.getByRole('button', { name: 'Delete the pack…' }).click();
  await question(page).getByRole('button', { name: 'Delete the pack' }).click();
  await eventually(() => state(page, ASTRO, PACK, 'Deep-sky1'), {});
  await settings.getByText('This pack was deleted').waitFor();
  await settings.getByRole('button', { name: 'Back to Emojis & Stickers' }).click();
  await heading('Emojis & Stickers').waitFor();
  await settings.getByRole('heading', { name: 'Sky watchers' }).waitFor();
  assert.equal(await settings.getByRole('heading', { name: 'Deep sky' }).count(), 0);
  await done();
});

check('Emojis of a room: a right that is lost keeps what was typed from going', async (view) => {
  const { page, settings, done } = await open(view, {
    at: at(ASTRO, 'emojis', '&settingsPack=sky'),
  });
  await settings.getByRole('textbox', { name: 'Name of the pack' }).fill('Mine now');
  await inWorld(
    page,
    `world.rooms.set(value, 'm.room.power_levels', { users: { '@iris:harbor.example': 50 } })`,
    ASTRO
  );
  await settings.getByRole('textbox').first().waitFor({ state: 'detached' });
  await settings.getByText(/^Only .* can change this\.$/).waitFor();
  assert.equal(await settings.getByRole('button', { name: 'Save', exact: true }).count(), 0);
  assert.deepEqual(await setBy(page, PACK), []);
  await done();
});

// Advanced.

check('Advanced: the ID, and the version with what the homeserver has', async (view) => {
  const { page, settings, done } = await open(view, { at: at(FILM, 'advanced') });
  await settings.getByRole('button', { name: 'Copy the ID of this room' }).click();
  await settings.getByText('Copied').waitFor();
  assert.equal(await pasted(page), FILM);
  await settings.getByText('Version 10. Your homeserver makes new ones in version 11.').waitFor();
  assert.equal(await settings.getByRole('button', { name: 'Upgrade this room' }).count(), 0);
  assert.equal(await settings.getByText('Developer tools').count(), 0);
  await done();
});

check('Advanced: an upgrade says what it does, and names the founders', async (view) => {
  const at_ = await open(view, { at: at(SKY, 'advanced') });
  const { page, settings, done } = at_;
  await settings.getByRole('button', { name: 'Upgrade this space' }).click();
  await question(page).getByText('You can’t undo this.', { exact: false }).waitFor();
  assert.equal(await question(page).getByText('Founders').count(), 0);
  await question(page).getByRole('button', { name: 'Version: 11' }).click();
  const versions = page.getByRole('menuitemradio');
  assert.deepEqual(
    await versions.evaluateAll((all) => all.map((one) => one.innerText.split('\n').join(': '))),
    [
      '11: Version recommended by your homeserver',
      'org.example.next: Not finished yet',
      '12',
      '10: Current space version',
      '9',
    ]
  );
  await page.getByRole('menuitemradio', { name: '12' }).click();
  const field = question(page).getByRole('textbox', { name: 'Matrix ID of another founder' });
  await field.fill('nobody');
  await field.press('Enter');
  await question(page).getByRole('alert').getByText('A Matrix ID looks like').waitFor();
  // Someone the account writes with is named under what is typed.
  await field.fill('fin');
  await question(page)
    .getByRole('button', { name: `Add ${FINN}` })
    .click();
  await field.fill('@nova:sky.example');
  await field.press('Enter');
  await field.fill('@rho:sky.example');
  await field.press('Enter');
  await question(page).getByRole('button', { name: 'Remove @rho:sky.example' }).click();
  assert.deepEqual(await unevenButtons(page), []);
  await question(page).getByRole('button', { name: 'Upgrade', exact: true }).click();
  await question(page).waitFor({ state: 'detached' });
  assert.deepEqual(await requests(page, 'POST'), [
    {
      method: 'POST',
      path: `/_matrix/client/v3/rooms/${encodeURIComponent(SKY)}/upgrade`,
      body: { new_version: '12', additional_creators: [FINN, '@nova:sky.example'] },
    },
  ]);
  await settings.getByText('This space was replaced').waitFor();
  await settings.getByText('This room has been replaced').waitFor();
  assert.equal(await settings.getByRole('button', { name: 'Upgrade this space' }).count(), 0);
  await done();
});

check('Advanced: a refused upgrade stays open and says why', async (view) => {
  const { page, settings, done } = await open(view, { at: at(HARBOR, 'advanced') });
  await inWorld(page, `world.refuse('raw.request', 'Not while it is snowing')`);
  await settings.getByRole('button', { name: 'Upgrade this space' }).click();
  await question(page).getByRole('button', { name: 'Upgrade', exact: true }).click();
  await question(page).getByRole('alert').getByText('Not while it is snowing').waitFor();
  await page.keyboard.press('Escape');
  await question(page).waitFor({ state: 'detached' });
  assert.equal(await settings.isVisible(), true);
  await done();
});

check('Advanced: from a replaced room to the new one, and back to the old', async (view) => {
  const { page, settings, address, done } = await open(view, { at: at(ASTRO, 'advanced') });
  await settings.getByText('Only Founders can change this.').waitFor();
  await inWorld(
    page,
    `const [room, film] = value;
     world.rooms.set(room, 'm.room.tombstone', { body: 'We moved', replacement_room: '!new:sky.example' });
     world.rooms.set(room, 'm.room.create', {
       room_version: '12', creators: [], predecessor: { room_id: film, event_id: '$last' },
     });`,
    [ASTRO, FILM]
  );
  await settings.getByText('We moved').waitFor();
  await settings.getByText('Film Club').waitFor();
  await settings.getByRole('button', { name: 'Join the new room' }).click();
  await settings.waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'room.join'), [
    { idOrAlias: '!new:sky.example', via: ['harbor.example'] },
  ]);
  assert.equal(await address(), '');
  assert.match(await page.evaluate(() => decodeURIComponent(window.location.hash)), /!new:sky/);
  // Back from there leads to the room they were opened over, not to them.
  const hash = () => page.evaluate(() => decodeURIComponent(window.location.hash));
  await page.goBack();
  await eventually(hash, '#/home/!room:harbor.example');
  assert.equal(await settings.count(), 0);
  await page.evaluate((search) => {
    window.location.hash += `?${search}`;
  }, at(ASTRO, 'advanced'));
  await settings.getByRole('button', { name: 'Open the new room' }).waitFor();
  await settings.getByRole('button', { name: 'Open the old room' }).click();
  await settings.waitFor({ state: 'detached' });
  assert.match(await hash(), /!film:harbor.example.*\$last/);
  await done();
});

check('Advanced: Back from the old room leads to where the settings were opened', async (view) => {
  const { page, settings, address, heading, phone, done } = await open(view);
  await inWorld(
    page,
    `const [room, old] = value;
     world.rooms.set(room, 'm.room.create', { room_version: '12', creators: [], predecessor: { room_id: old } });`,
    [FILM, ASTRO]
  );
  const hash = () => page.evaluate(() => decodeURIComponent(window.location.hash));
  const before = await hash();
  await page.evaluate(() => document.querySelector('[aria-label="Settings"]').click());
  await settings.getByRole('button', { name: 'Privacy', exact: true }).click();
  await settings.getByRole('button', { name: 'Film Club' }).click();
  await eventually(async () => new URLSearchParams(await address()).get('settings'), 'mine-media');
  await heading('Media & Search').waitFor();
  if (phone) await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Advanced', exact: true }).click();
  await settings.getByRole('button', { name: 'Open the old room' }).click();
  await settings.waitFor({ state: 'detached' });
  const entries = await page.evaluate(() => window.history.state.idx);
  await page.goBack();
  await eventually(() => page.evaluate(() => window.history.state.idx), entries - 1);
  assert.equal(await hash(), before);
  assert.equal(await settings.count(), 0);
  await done();
});

check('Advanced: what developers find', async (view) => {
  const { page, settings, done } = await open(view, {
    at: at(ASTRO, 'advanced'),
    stored: DEVELOPER,
  });
  const dialog = page.getByTestId('json-dialog');
  await settings.getByRole('button', { name: 'Write an event' }).click();
  await dialog.getByRole('textbox', { name: 'Type' }).fill(' org.example.hello ');
  await dialog.getByRole('textbox', { name: 'Content' }).fill('{ "word": ');
  await dialog.getByRole('button', { name: 'Send' }).click();
  await dialog.getByRole('alert').first().waitFor();
  assert.deepEqual(await asked(page, 'timeline.sendConfirmed'), []);
  await dialog.getByRole('textbox', { name: 'Content' }).fill('[1]');
  await dialog.getByRole('button', { name: 'Send' }).click();
  await dialog.getByRole('alert').first().waitFor();
  assert.deepEqual(await asked(page, 'timeline.sendConfirmed'), []);
  await dialog.getByRole('textbox', { name: 'Content' }).fill('{ "word": "hi" }');
  await inWorld(page, `world.refuse('timeline.sendConfirmed', 'Not allowed here')`);
  await dialog.getByRole('button', { name: 'Send' }).click();
  await dialog.getByRole('alert').getByText('Not allowed here').waitFor();
  await inWorld(page, 'world.heal()');
  await dialog.getByRole('button', { name: 'Send' }).click();
  await dialog.waitFor({ state: 'detached' });
  const hello = { roomId: ASTRO, eventType: 'org.example.hello', content: { word: 'hi' } };
  assert.deepEqual(await asked(page, 'timeline.sendConfirmed'), [hello, hello]);

  // The state is asked for once it is wanted.
  const whole = `/_matrix/client/v3/rooms/${encodeURIComponent(ASTRO)}/state`;
  const reads = async () =>
    (await requests(page, 'GET')).filter((one) => one.path === whole).length;
  assert.equal(await reads(), 0);
  await settings.getByRole('button', { name: 'Show the state events' }).click();
  await settings.getByRole('textbox', { name: 'Find state by its type' }).fill('room.topic');
  await settings.getByRole('button', { name: 'm.room.topic' }).click();
  // What is not changed is not written.
  await dialog.getByRole('textbox', { name: 'Content' }).waitFor();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await setBy(page, 'm.room.topic'), []);
  await settings.getByRole('button', { name: 'm.room.topic' }).click();
  await dialog.getByRole('textbox', { name: 'Content' }).fill('{ "topic": "By hand" }');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await state(page, ASTRO, 'm.room.topic'), { topic: 'By hand' });
  assert.equal(await reads(), 2);
  // What was set shows, also when the state cannot be read again.
  await inWorld(page, `world.refuse('raw.request', 'No answer')`);
  await settings.getByRole('button', { name: 'm.room.topic' }).click();
  await dialog.getByRole('textbox', { name: 'Content' }).fill('{ "topic": "Once more" }');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  await settings.getByText('Dirac could not read the state').waitFor();
  await settings.getByRole('button', { name: 'm.room.topic' }).click();
  assert.deepEqual(
    JSON.parse(await dialog.getByRole('textbox', { name: 'Content' }).inputValue()),
    { topic: 'Once more' }
  );
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await inWorld(page, 'world.heal()');
  // Only a founder may set this one.
  await settings.getByRole('textbox', { name: 'Find state by its type' }).fill('m.room.create');
  await settings.getByRole('button', { name: 'm.room.create' }).click();
  await dialog.getByText('"room_version"', { exact: false }).waitFor();

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await settings.getByRole('button', { name: 'Add account data' }).click();
  await dialog.getByRole('textbox', { name: 'Type' }).fill('org.example.note');
  await dialog.getByRole('textbox', { name: 'Content' }).fill('{ "a": 1 }');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await settings.getByRole('button', { name: 'org.example.note' }).waitFor();
  assert.deepEqual(await asked(page, 'account.setData'), [
    { roomId: ASTRO, type: 'org.example.note', content: { a: 1 } },
  ]);
  await done();
});

// Only for the account.

check('Notifications of a room: muted, its own levels, and @room', async (view) => {
  const { page, settings, done } = await open(view, { at: at(ASTRO, 'mine-notifications') });
  const kept = async () => {
    const all = await page.evaluate(
      (id) => window.preferences.world.read(id, 'chat.dirac.room_notifications'),
      MIKA
    );
    return all.rooms['!astro:harbor.example'] ?? null;
  };
  const line = (name) => settings.getByRole('radiogroup', { name });
  await eventually(
    () => line('Any message').getByRole('radio', { name: 'Silent' }).getAttribute('aria-checked'),
    'true'
  );
  await line('Mentions and keywords').getByRole('radio').last().click();
  await line('Any message').getByRole('radio').first().click();
  await settings.getByRole('switch', { name: 'Let @room notify you' }).click();
  await eventually(async () => {
    const { regular, special, suppress_at_room: quiet } = await kept();
    return [regular ?? null, typeof special, quiet];
  }, [null, 'string', true]);
  await settings.getByRole('switch', { name: 'Mute this room' }).click();
  await eventually(() => asked(page, 'notifications.muteRoom'), [{ roomId: ASTRO, muted: true }]);
  await eventually(
    () => settings.getByRole('switch', { name: 'Let @room notify you' }).isDisabled(),
    true
  );
  await done();
});

check(
  'A room muted in another app is muted on a device that shares no rooms, too',
  async (view) => {
    const { page, settings, done } = await open(view, {
      at: at(ASTRO, 'mine-notifications'),
      stored: { settings: { syncRoomNotificationOverrides: false } },
    });
    const mute = settings.getByRole('switch', { name: 'Mute this room' });
    const here = () =>
      page.evaluate((id) => localStorage.getItem(`roomNotificationOverrides${id}`), MIKA);
    const elsewhere = (muted) =>
      inWorld(page, 'world.mute(value.id, value.room, value.muted);', {
        id: MIKA,
        room: ASTRO,
        muted,
      });
    // What stands under the switch, which says whom the mute is for.
    const saysHere = () =>
      mute.evaluate((one) => {
        const does = document.getElementById(one.getAttribute('aria-describedby') ?? '');
        return /marks here\./.test(does?.textContent ?? '');
      });
    await mute.and(settings.getByRole('switch', { checked: false })).waitFor();
    assert.equal(await saysHere(), true, 'a mute made here would stay here');
    await settings
      .getByText(
        'Room notification settings aren’t syncing on this device. Rooms muted on your account stay muted here.',
        { exact: true }
      )
      .waitFor();
    const before = await here();
    await elsewhere(true);
    await mute.and(settings.getByRole('switch', { checked: true })).waitFor();
    assert.equal(await saysHere(), false, 'this one is the account’s');
    assert.equal(
      await settings.getByRole('switch', { name: 'Let @room notify you' }).isDisabled(),
      true
    );
    assert.equal(await here(), before, 'none of this device’s own');
    // What the backend is handed stays this device's own, or the mute would never end.
    const rules = await asked(page, 'notifications.setRules');
    assert.ok(rules.every(({ rooms }) => rooms.every(({ muted }) => !muted)));
    await elsewhere(false);
    await mute.and(settings.getByRole('switch', { checked: false })).waitFor();

    await elsewhere(true);
    await mute.and(settings.getByRole('switch', { checked: true })).waitFor();
    await mute.click();
    await mute.and(settings.getByRole('switch', { checked: false })).waitFor();
    await eventually(
      () => asked(page, 'notifications.muteRoom'),
      [{ roomId: ASTRO, muted: false }]
    );
    // A mute made here goes nowhere.
    await mute.click();
    await mute.and(settings.getByRole('switch', { checked: true })).waitFor();
    assert.equal(await saysHere(), true);
    assert.equal((await asked(page, 'notifications.muteRoom')).length, 1);

    // Unmuting that fails is told, and the room shows as it is: muted.
    await mute.click();
    await mute.and(settings.getByRole('switch', { checked: false })).waitFor();
    await elsewhere(true);
    await mute.and(settings.getByRole('switch', { checked: true })).waitFor();
    await inWorld(page, `world.refuse('notifications.muteRoom', value);`, 'Not now');
    await mute.click();
    const told = page.getByText('Couldn’t unmute this room. Try again.', { exact: true });
    await told.last().waitFor();
    await mute.and(settings.getByRole('switch', { checked: true })).waitFor();
    await inWorld(page, 'world.heal();', null);
    await mute.click();
    await told.last().waitFor({ state: 'detached' });
    await mute.and(settings.getByRole('switch', { checked: false })).waitFor();
    await done();
  }
);

check('Media & Search of a room: hidden media, fetching ahead, the index', async (view) => {
  const { page, settings, heading, done } = await open(view, { at: at(ASTRO, 'mine-media') });
  await settings
    .getByRole('switch', { name: 'Allow automatic media loading in this room' })
    .click();
  await eventually(
    () =>
      page.evaluate(
        (id) => window.preferences.world.read(id, 'chat.dirac.hidden_media').room_ids.sort(),
        MIKA
      ),
    [ASTRO, FILM]
  );
  await settings.getByRole('radio', { name: 'Never' }).click();
  await settings
    .getByText('Dirac removes media downloaded in advance for this room from this device.')
    .waitFor();
  assert.deepEqual(await asked(page, 'prefetch.setRoomChoice'), [
    { roomId: ASTRO, choice: 'never' },
  ]);
  const fetchOlder = settings.getByRole('button', { name: 'Fetch older messages for the index' });
  await inWorld(page, `world.refuse('search.pickRoom', 'The timeline is not ready')`);
  await fetchOlder.click();
  await settings.getByRole('alert').getByText('The timeline is not ready').waitFor();
  await inWorld(page, 'world.heal()');
  await fetchOlder.click();
  await settings.getByRole('button', { name: 'Stop fetching older messages' }).waitFor();
  await settings.getByRole('button', { name: 'Delete the index of this room' }).click();
  await question(page)
    .getByRole('button', { name: /^Delete/ })
    .click();
  await question(page).waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'search.forgetRoom'), [{ roomId: ASTRO }]);
  await settings.getByRole('button', { name: /^Search index of all rooms/ }).click();
  await heading('Indexed Rooms').waitFor();
  await settings.getByRole('button', { name: 'Back to Astrophotography' }).click();
  await heading('Media & Search').waitFor();
  await done();
});

check('Sidebar: a space stays there while its account is folded', async (view) => {
  const { page, settings, done } = await open(view, { at: at(SKY, 'mine-rail') });
  const stays = settings.getByRole('switch', { name: 'Keep this space in the sidebar' });
  await stays.click();
  await eventually(() => stays.getAttribute('aria-checked'), 'true');
  await eventually(
    () =>
      page.evaluate(
        (id) => window.preferences.world.read(id, 'chat.dirac.pinned_spaces')?.room_ids ?? null,
        MIKA
      ),
    [SKY]
  );
  await done();
});

// What holds on every page.

[
  ['room-menu', at(ASTRO, 'menu'), ['phone']],
  ['room-notifications', at(ASTRO, 'mine-notifications')],
  ['room-media', at(ASTRO, 'mine-media')],
  ['room-overview', at(ASTRO, 'overview')],
  ['room-access', at(ASTRO, 'access')],
  ['room-members', at(ASTRO, 'members')],
  ['room-permissions', at(ASTRO, 'permissions')],
  ['room-roles', at(ASTRO, 'roles')],
  ['room-emojis', at(ASTRO, 'emojis')],
  ['room-pack', at(ASTRO, 'emojis', '&settingsPack=sky')],
  ['room-advanced', at(ASTRO, 'advanced')],
  ['space-rail', at(SKY, 'mine-rail')],
  ['space-overview', at(SKY, 'overview')],
  ['space-access', at(SKY, 'access')],
  ['space-permissions', at(SKY, 'permissions')],
].forEach(([name, address, views]) => checkPage(name, address, '', views));

await run();
