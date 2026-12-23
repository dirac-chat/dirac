// What the permissions of a room and of a space send: the power levels, and
// the names, colors and icons a room gives its levels.

import assert from 'node:assert/strict';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';
import { ME, PICTURE, ROOM, withRoomOptions } from './support/roomOptions.mjs';

const state = (type, content) => ['state', ROOM, type, '', content];
const readState = (type) => ['read state', ROOM, type, ''];
const LEVELS = 'm.room.power_levels';
const NAMES = 'in.cinny.room.power_level_tags';

/** Every level a room's page lists, as it is without one of its own. */
const roomEvents = {
  'm.room.message': 0,
  'm.sticker': 0,
  'm.reaction': 0,
  'm.room.redaction': 0,
  'm.room.pinned_events': 50,
  'm.room.avatar': 50,
  'm.room.name': 50,
  'm.room.topic': 50,
  'm.room.join_rules': 50,
  'm.room.canonical_alias': 50,
  [LEVELS]: 50,
  [NAMES]: 50,
  'm.room.encryption': 50,
  'm.room.history_visibility': 50,
  'm.room.tombstone': 50,
  'im.ponies.room_emotes': 50,
  'm.room.server_acl': 50,
  'im.vector.modular.widgets': 50,
};
const spaceEvents = {
  'm.space.child': 50,
  'm.room.avatar': 50,
  'm.room.name': 50,
  'm.room.topic': 50,
  'm.room.join_rules': 50,
  'm.room.canonical_alias': 50,
  [LEVELS]: 50,
  [NAMES]: 50,
  'm.room.tombstone': 50,
  'im.ponies.room_emotes': 50,
  'm.room.server_acl': 50,
};

await withRoomOptions(async (harness) => {
  const { page, mount, settled, sent, traffic, forget, expectSent, check, fail, heal } = harness;

  // Where the controls are.
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const setting = (title) => page.getByText(title, { exact: true }).last().locator('xpath=../..');
  const shows = (text) => page.getByText(text, { exact: true }).first().waitFor();
  const gone = (text) =>
    page.getByText(text, { exact: true }).first().waitFor({ state: 'detached' });
  /** The control with a permission's level. */
  const level = (permission) => setting(permission).getByRole('button').first();
  /** Gives a permission another level, picked by its name and number. */
  const setLevel = async (permission, name, number) => {
    await level(permission).click();
    await page.getByRole('button', { name: new RegExp(`^${name}\\s*${number}$`) }).click();
  };
  const apply = () => button('Apply Changes').click();
  const reset = () => button('Reset').click();
  const pending = () => button('Apply Changes').waitFor();
  const applied = () => button('Apply Changes').waitFor({ state: 'detached' });
  /** The editor of the levels' names. */
  const names = {
    open: () => button('Edit').click(),
    close: () => button('Permissions').last().click(),
    create: () => button('Create').click(),
    name: () => page.locator('input[name="nameInput"]'),
    number: () => page.locator('input[name="powerInput"]'),
    save: () => button('Save').click(),
    /** The color's picker comes before the icon's. */
    removeColor: async () => {
      await button('Pick').first().click();
      await button('Remove').click();
      await page.keyboard.press('Escape');
    },
    importIcon: async (file) => {
      const chooser = page.waitForEvent('filechooser');
      await button('Import').click();
      await (await chooser).setFiles(file);
    },
    row: (name) =>
      page
        .getByText(name, { exact: true })
        .last()
        .locator('xpath=ancestor::*[count(.//button) >= 1][1]'),
    edit: (name) => button('Edit', names.row(name)).click(),
    /** The button beside Edit, which has no name of its own. */
    remove: (name) => names.row(name).getByRole('button').first(),
  };

  const usual = { users: { [ME]: 100 }, users_default: 0, state_default: 50 };
  const opened = async (options = {}) => {
    await mount({ levels: usual, ...options });
    await button('Permissions').click();
    await shows('Default Power');
    await settled();
    await forget();
  };

  await check('Levels the event leaves out have their usual names and can be picked', async () => {
    await opened({ levels: { users: { [ME]: 100 } } });
    assert.match(await level('Default Power').innerText(), /^Member$/);
    assert.match(await level('Kick').innerText(), /^Moderator\s+& Above$/);
    await setLevel('Invite', 'Moderator', 50);
    await setLevel('Kick', 'Member', 0);
    await reset();
    await applied();
  });

  await check('One changed level is written into the event as the room has it', async () => {
    const stored = {
      users: { [ME]: 100, '@kim:example.org': 50 },
      events: { 'org.example.custom': 30, 'm.room.name': 100 },
      kick: 100,
      historical: 100,
      'org.example.note': 1,
    };
    await opened({ levels: stored });
    await setLevel('Ban', 'Admin', 100);
    await pending();
    assert.deepEqual(await traffic(), []);
    await apply();
    await applied();
    await settled();
    assert.deepEqual(await traffic(), [
      readState(LEVELS),
      state(LEVELS, {
        ...stored,
        events: { ...roomEvents, ...stored.events },
        notifications: { room: 50 },
        events_default: 0,
        state_default: 50,
        invite: 0,
        kick: 100,
        ban: 100,
        redact: 50,
      }),
    ]);
  });

  await check('Several changes go in one event, the default level with them', async () => {
    await opened();
    await setLevel('Default Power', 'Moderator', 50);
    await setLevel('Ping @room', 'Admin', 100);
    await setLevel('Other Message Events', 'Moderator', 50);
    await setLevel('Other Settings', 'Admin', 100);
    await setLevel('Send Messages', 'Moderator', 50);
    await apply();
    await expectSent([
      state(LEVELS, {
        users: { [ME]: 100 },
        users_default: 50,
        events: { ...roomEvents, 'm.room.message': 50 },
        notifications: { room: 100 },
        events_default: 50,
        state_default: 100,
        invite: 0,
        kick: 50,
        ban: 50,
        redact: 50,
      }),
    ]);
  });

  await check('What was picked and taken back, or reset, sends nothing', async () => {
    await opened();
    await setLevel('Kick', 'Admin', 100);
    await pending();
    await setLevel('Kick', 'Moderator', 50);
    await applied();
    await setLevel('Kick', 'Admin', 100);
    await reset();
    await applied();
    await settled();
    assert.deepEqual(await sent(), []);
  });

  await check('A refused change stays picked and can be sent again', async () => {
    await opened();
    await fail(`room.setState ${LEVELS}`);
    await setLevel('Invite', 'Moderator', 50);
    await apply();
    await shows('Failed to apply changes! Please try again.');
    await settled();
    assert.equal((await sent()).length, 1);
    await heal();
    await forget();
    await apply();
    await applied();
    const [[, , type, , content]] = await sent();
    assert.equal(type, LEVELS);
    assert.equal(content.invite, 50);
  });

  await check('A user below the levels sees them and changes none', async () => {
    await opened({ levels: { users: { [ME]: 0 } } });
    assert.ok(await level('Ban').isDisabled());
    assert.ok(await level('Default Power').isDisabled());
    assert.equal(await button('Edit').count(), 0);
  });

  await check('The names have a right of their own', async () => {
    await opened({ levels: { users: { [ME]: 50 }, events: { [LEVELS]: 100 } } });
    assert.ok(await level('Ban').isDisabled());
    await button('Edit').waitFor();
    await opened({ levels: { users: { [ME]: 50 }, events: { [NAMES]: 100 } } });
    assert.ok(!(await level('Ban').isDisabled()));
    assert.equal(await button('Edit').count(), 0);
  });

  await check('A space writes the levels its own page lists', async () => {
    await opened({ space: true, levels: { users: { [ME]: 100 } } });
    await setLevel('Manage space rooms', 'Admin', 100);
    await apply();
    await expectSent([
      state(LEVELS, {
        users: { [ME]: 100 },
        events: { ...spaceEvents, 'm.space.child': 100 },
        events_default: 0,
        state_default: 50,
        invite: 0,
        kick: 50,
        ban: 50,
      }),
    ]);
  });

  const admin = { name: 'Admin', color: '#0088ff' };
  const moderator = { name: 'Moderator', color: '#1fd81f' };
  const member = { name: 'Member', color: '#91cfdf' };

  await check('A new name goes with one for every level in use, in one event', async () => {
    await opened();
    await names.open();
    await names.create();
    await names.name().fill('  Bot ');
    await names.number().fill('75');
    await names.save();
    await pending();
    assert.deepEqual(await sent(), []);
    await apply();
    await expectSent([state(NAMES, { 0: member, 50: moderator, 75: { name: 'Bot' }, 100: admin })]);
  });

  const team = {
    10: { name: 'Helper', color: '#123456', icon: { key: '🔧' } },
    50: { name: 'Crew' },
  };

  await check('A renamed level keeps its color and icon', async () => {
    await opened({ state: [[NAMES, '', team]] });
    await names.open();
    await names.edit('Helper');
    assert.equal(await names.number().getAttribute('readonly'), '');
    await names.name().fill('Mechanic');
    await names.save();
    await apply();
    await expectSent([
      state(NAMES, { ...team, 0: member, 100: admin, 10: { ...team[10], name: 'Mechanic' } }),
    ]);
  });

  await check('A name is deleted only for a level nothing uses', async () => {
    await opened({ state: [[NAMES, '', team]] });
    await names.open();
    await names.remove('Crew').click({ force: true });
    await settled();
    assert.equal(await button('Apply Changes').count(), 0);
    await names.remove('Helper').click();
    await button('Undo').click();
    await applied();
    await names.remove('Helper').click();
    await apply();
    await expectSent([state(NAMES, { 0: member, 50: team[50], 100: admin })]);
  });

  await check('An icon is uploaded, and a color taken away', async () => {
    await opened();
    await names.open();
    await names.edit('Admin');
    await names.removeColor();
    await names.importIcon(PICTURE);
    await button('Import').waitFor({ state: 'detached' });
    await names.save();
    await pending();
    assert.deepEqual(await sent(), []);
    await apply();
    const icon = { key: 'mxc://example.org/uploaded' };
    await expectSent([state(NAMES, { 0: member, 50: moderator, 100: { name: 'Admin', icon } })]);
  });

  await check('A photo taken as an icon does not say where it was taken', async () => {
    await opened();
    await names.open();
    await names.edit('Admin');
    await names.importIcon(PLACED_PHOTO);
    await button('Import').waitFor({ state: 'detached' });
    await settled();
    assert.deepEqual(await uploadsTell(page), [{ camera: true, place: false }]);
  });

  await check('Leaving the names without applying sends nothing', async () => {
    await opened();
    await names.open();
    await names.edit('Moderator');
    await names.name().fill('Steward');
    await names.save();
    await pending();
    await names.close();
    await gone('New Power Level');
    await settled();
    assert.deepEqual(await sent(), []);
  });

  console.log('Permissions and the names of their levels: what is sent passed.');
});
