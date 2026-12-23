// What the general settings of a room and of a space send, in which order and
// how often: name, topic and picture, access, history, encryption, the
// public directory, media fetched ahead, addresses and the upgrade.

import assert from 'node:assert/strict';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';
import {
  ANNEX,
  API,
  GUILD,
  HARBOR,
  ME,
  PICTURE,
  ROOM,
  enc,
  withRoomOptions,
} from './support/roomOptions.mjs';

const room = enc(ROOM);
const state = (type, content) => ['state', ROOM, type, '', content];
const readState = (type) => ['read state', ROOM, type, ''];
const address = (name) => `#${name}:example.org`;
const addressPath = (name) => `${API}/directory/room/${enc(address(name))}`;
const LISTING = `${API}/directory/list/room/${room}`;
const ADDRESSES = `${API}/rooms/${room}/aliases`;

await withRoomOptions(async (harness) => {
  const { page, mount, settled, sent, traffic, forget, expectSent, check, fail, heal } = harness;

  // Where the controls are.
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const setting = (title) => page.getByText(title, { exact: true }).locator('xpath=../..');
  const shows = (text) => page.getByText(text, { exact: true }).first().waitFor();
  const profile = {
    edit: () => button('Edit').click(),
    name: () => page.locator('input[name="nameInput"]'),
    topic: () => page.locator('textarea[name="topicTextArea"]'),
    save: () => button('Save').click(),
    cancel: () => button('Cancel').click(),
    removePicture: () => button('Remove').click(),
    pickPicture: async (file) => {
      const chooser = page.waitForEvent('filechooser');
      await button('Upload').click();
      await (await chooser).setFiles(file);
    },
    closed: () => profile.name().waitFor({ state: 'detached' }),
  };
  /** Picks one of a setting's choices; its button is named by the setting and the choice now taken. */
  const choose = async (title, now, choice) => {
    await button(`${title} ${now}`, setting(title)).click();
    await button(choice).last().click();
  };
  const access = (now, choice, title = 'Room Access') => choose(title, now, choice);
  const directory = () => setting('Publish to Directory').getByRole('switch');
  const published = (name) =>
    page
      .getByText(address(name), { exact: true })
      .first()
      .locator('xpath=ancestor::*[.//button][1]');
  const localAddresses = () => button('Expand', setting('Local Addresses')).click();
  const pickAddress = (name) =>
    page
      .getByText(address(name), { exact: true })
      .last()
      .locator('xpath=../..')
      .getByRole('checkbox')
      .click();
  const addAddress = async (name) => {
    await page.locator('input[name="aliasInput"]').fill(name);
    await page.locator('input[name="aliasInput"]').press('Enter');
  };
  const upgrade = {
    open: () => button('Upgrade').click(),
    version: async (now, version) => {
      await button(`Version ${now}`).click();
      await button(version).click();
    },
    confirm: (kind = 'Room') => button(`Upgrade ${kind}`).click(),
    closed: () =>
      page
        .getByText('This action is irreversible!', { exact: true })
        .waitFor({ state: 'detached' }),
  };

  /** Opens settings and waits for what they read on opening. */
  const open = async (options = {}) => {
    await mount(options);
    await shows(options.space ? 'Space Access' : 'Room Access');
    await settled();
  };
  const opened = async (options) => {
    await open(options);
    await forget();
  };

  await check('Opening reads the directory entry and the addresses, once each', async () => {
    await open();
    assert.deepEqual(await traffic(), [
      ['GET', LISTING],
      ['GET', ADDRESSES],
    ]);
  });

  await check('Picture, name and topic go in this order, trimmed, only when changed', async () => {
    const before = [
      ['m.room.topic', '', { topic: 'Tools' }],
      ['m.room.avatar', '', { url: 'mxc://example.org/old' }],
    ];
    await opened({ state: before });
    await profile.edit();
    await profile.removePicture();
    await profile.name().fill('  Machine shop ');
    await profile.topic().fill(' Mind the lathe\n');
    await profile.save();
    await expectSent([
      state('m.room.avatar', { url: null }),
      state('m.room.name', { name: 'Machine shop' }),
      state('m.room.topic', { topic: 'Mind the lathe' }),
    ]);
    await profile.closed();

    await profile.edit();
    await profile.topic().fill('');
    await profile.save();
    await expectSent([state('m.room.topic', { topic: '' })]);
    await profile.closed();

    await profile.edit();
    await profile.save();
    await settled();
    assert.deepEqual(await sent(), []);
    await profile.name().fill('Never mind');
    await profile.cancel();
    await profile.closed();
    assert.deepEqual(await sent(), []);
  });

  await check('A new picture is uploaded, and set only by Save', async () => {
    await opened();
    await profile.edit();
    await profile.pickPicture(PICTURE);
    await button('Remove').waitFor();
    await settled();
    const uploads = (await harness.calls()).filter(({ method }) => method === 'media.upload');
    assert.equal(uploads.length, 1);
    assert.deepEqual(await sent(), []);
    await profile.save();
    await expectSent([state('m.room.avatar', { url: 'mxc://example.org/uploaded' })]);
  });

  await check('A photo set as the picture does not say where it was taken', async () => {
    await opened();
    await profile.edit();
    // One made smaller is drawn anew, so this is about one kept as it is.
    const optimize = page.getByRole('switch', { name: 'Optimize profile pictures' });
    await optimize.click();
    await profile.pickPicture(PLACED_PHOTO);
    await button('Remove').waitFor();
    await settled();
    assert.deepEqual(await uploadsTell(page), [{ camera: true, place: false }]);
    await optimize.click();
  });

  await check('A refused name stops before the topic and keeps the form', async () => {
    await opened();
    await fail('room.setState m.room.name', 'The name was refused');
    await profile.edit();
    await profile.name().fill('Refused');
    await profile.topic().fill('Not sent');
    await profile.save();
    await shows('The name was refused');
    await settled();
    assert.deepEqual(await sent(), [state('m.room.name', { name: 'Refused' })]);
    assert.equal(await profile.topic().inputValue(), 'Not sent');
    await heal();
    await forget();
    await profile.save();
    await expectSent([
      state('m.room.name', { name: 'Refused' }),
      state('m.room.topic', { topic: 'Not sent' }),
    ]);
  });

  await check('Each part of the profile needs its own level', async () => {
    await opened({
      levels: { users: { [ME]: 50 }, events: { 'm.room.name': 100, 'm.room.avatar': 100 } },
    });
    await profile.edit();
    assert.equal(await profile.name().getAttribute('readonly'), '');
    assert.equal(await profile.topic().getAttribute('readonly'), null);
    assert.ok(await button('Upload').isDisabled());
    await profile.topic().fill('Allowed');
    await profile.save();
    await expectSent([state('m.room.topic', { topic: 'Allowed' })]);
  });

  await check('Without any level nothing can be changed', async () => {
    await opened({
      levels: { users: { [ME]: 0 } },
      state: [
        ['m.room.join_rules', '', { join_rule: 'public' }],
        ['m.room.canonical_alias', '', { alias: address('shop') }],
      ],
    });
    assert.equal(await button('Edit').count(), 0);
    assert.ok(await button('Room Access Public').isDisabled());
    assert.ok(await button('Message History Visibility All Messages').isDisabled());
    assert.ok(await button('Enable', setting('Room Encryption')).isDisabled());
    assert.ok(await directory().isDisabled());
    assert.ok(await button('Upgrade').isDisabled());
    assert.equal(await button('Unset Main').count(), 0);
    assert.deepEqual(await sent(), []);
  });

  await check('Access changes only the rule and keeps the rest of the event', async () => {
    const allow = [{ type: 'm.room_membership', room_id: HARBOR }];
    await opened({
      state: [['m.room.join_rules', '', { join_rule: 'invite', allow, 'org.example.note': 1 }]],
    });
    await access('Invite Only', 'Public');
    await harness.until(async () => (await sent()).length === 1);
    assert.deepEqual(await traffic(), [
      ['GET', `${API}/rooms/${room}/state/m.room.join_rules`],
      state('m.room.join_rules', { join_rule: 'public', allow, 'org.example.note': 1 }),
    ]);
    await forget();
    await access('Public', 'Knock & Invite');
    await expectSent([
      state('m.room.join_rules', { join_rule: 'knock', allow, 'org.example.note': 1 }),
    ]);
  });

  await check('Space members: the spaces that name the room and are named by it', async () => {
    const via = { via: ['example.org'] };
    await opened({
      openedIn: GUILD,
      state: [
        ['m.space.parent', HARBOR, via],
        ['m.space.parent', '!gone:example.org', via],
        ['m.room.join_rules', '', { join_rule: 'invite', allow: [{ type: 'org.example.old' }] }],
      ],
      elsewhere: { [HARBOR]: [['m.space.child', ROOM, via]] },
    });
    await access('Invite Only', 'Space Members');
    await harness.until(async () => (await sent()).length === 1);
    assert.deepEqual(await traffic(), [
      ['GET', `${API}/rooms/${room}/state`],
      ['GET', `${API}/joined_rooms`],
      ['GET', `${API}/rooms/${enc(HARBOR)}/state/m.space.child/${room}`],
      ['GET', `${API}/rooms/${room}/state/m.room.join_rules`],
      state('m.room.join_rules', {
        join_rule: 'restricted',
        allow: [{ type: 'm.room_membership', room_id: HARBOR }],
      }),
    ]);
    await shows('Members of Harbor can join.');
    await forget();

    // A rule that followed spaces already keeps every entry it had.
    await harness.remoteState('m.room.join_rules', {
      join_rule: 'restricted',
      allow: [
        { type: 'org.example.other', id: 1 },
        { type: 'm.room_membership', room_id: ANNEX },
      ],
    });
    await access('Space Members', 'Space Members or Knock');
    await expectSent([
      state('m.room.join_rules', {
        join_rule: 'knock_restricted',
        allow: [
          { type: 'org.example.other', id: 1 },
          { type: 'm.room_membership', room_id: ANNEX },
          { type: 'm.room_membership', room_id: HARBOR },
        ],
      }),
    ]);
  });

  await check('Space members: the open space when the room names none', async () => {
    await opened({
      openedIn: GUILD,
      elsewhere: { [GUILD]: [['m.space.child', ROOM, { via: ['example.org'] }]] },
    });
    await access('Invite Only', 'Space Members');
    await expectSent([
      state('m.room.join_rules', {
        join_rule: 'restricted',
        allow: [{ type: 'm.room_membership', room_id: GUILD }],
      }),
    ]);
  });

  await check('Access is left alone when no space lists the room, or a read fails', async () => {
    await opened({ openedIn: GUILD });
    await access('Invite Only', 'Space Members');
    await shows(
      'This room is in no space whose members it could let in, so its access was left as it was.'
    );
    await fail(`GET rooms/${ROOM}/state/m.room.join_rules`, 'No answer', 500);
    await access('Invite Only', 'Public');
    await shows('No answer');
    await settled();
    assert.deepEqual(await sent(), []);
  });

  await check('The rules on offer follow the room version and the space', async () => {
    const offered = async (options) => {
      await opened(options);
      await button('Room Access Invite Only').click();
      await button('Public').waitFor();
      const names = [];
      for (const name of ['Knock & Invite', 'Space Members', 'Space Members or Knock']) {
        // eslint-disable-next-line no-await-in-loop
        if ((await button(name).count()) > 0) names.push(name);
      }
      return names;
    };
    assert.deepEqual(await offered({ version: '6', openedIn: GUILD }), []);
    assert.deepEqual(await offered({ version: '7', openedIn: GUILD }), ['Knock & Invite']);
    assert.deepEqual(await offered({ version: '8', openedIn: GUILD }), [
      'Knock & Invite',
      'Space Members',
    ]);
    assert.deepEqual(await offered({ version: '10', openedIn: GUILD }), [
      'Knock & Invite',
      'Space Members',
      'Space Members or Knock',
    ]);
    assert.deepEqual(await offered({ version: '10' }), ['Knock & Invite']);
  });

  await check('Who sees the history', async () => {
    await opened();
    const steps = [
      ['All Messages', 'After Invite', 'invited'],
      ['After Invite', 'After Join', 'joined'],
      ['After Join', 'All Messages (Guests)', 'world_readable'],
      ['All Messages (Guests)', 'All Messages', 'shared'],
    ];
    for (const [now, choice, value] of steps) {
      // eslint-disable-next-line no-await-in-loop
      await choose('Message History Visibility', now, choice);
      // eslint-disable-next-line no-await-in-loop
      await expectSent([state('m.room.history_visibility', { history_visibility: value })]);
    }
  });

  await check('Encryption is turned on only after the question', async () => {
    await opened();
    await button('Enable', setting('Room Encryption')).click();
    await shows('Are you sure? Once enabled, encryption cannot be disabled!');
    await page.keyboard.press('Escape');
    await settled();
    assert.deepEqual(await sent(), []);
    await button('Enable', setting('Room Encryption')).click();
    await button('Enable E2E Encryption').click();
    await expectSent([state('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' })]);
    await setting('Room Encryption').getByText('Enabled', { exact: true }).waitFor();
  });

  await check('The public directory is written, then read again', async () => {
    const state0 = [['m.room.join_rules', '', { join_rule: 'public' }]];
    await opened({ state: state0 });
    await directory().click();
    await harness.until(async () => (await traffic()).length === 2);
    assert.deepEqual(await traffic(), [
      ['PUT', LISTING, { visibility: 'public' }],
      ['GET', LISTING],
    ]);
    await settled();
    await forget();
    await directory().click();
    await harness.until(async () => (await traffic()).length === 2);
    assert.deepEqual(await traffic(), [
      ['PUT', LISTING, { visibility: 'private' }],
      ['GET', LISTING],
    ]);
  });

  await check('Media ahead: the choice of this room, and none without the ability', async () => {
    await opened({ prefetch: 'always' });
    await choose('Pre-fetch media', 'Always', 'Never');
    await expectSent([['prefetch.setRoomChoice', { roomId: ROOM, choice: 'never' }]]);
    await choose('Pre-fetch media', 'Never', 'Default');
    await expectSent([['prefetch.setRoomChoice', { roomId: ROOM, choice: 'default' }]]);
    await opened();
    assert.equal(await page.getByText('Pre-fetch media', { exact: true }).count(), 0);
  });

  await check('The main address is taken from the event as the room has it now', async () => {
    await opened({
      state: [
        [
          'm.room.canonical_alias',
          '',
          { alias: address('shop'), alt_aliases: [address('tools'), address('lathe')] },
        ],
      ],
    });
    await button('Set Main', published('lathe')).click();
    await harness.until(async () => (await sent()).length === 1);
    await settled();
    assert.deepEqual(await traffic(), [
      readState('m.room.canonical_alias'),
      state('m.room.canonical_alias', {
        alias: address('lathe'),
        alt_aliases: [address('shop'), address('tools')],
      }),
    ]);
    await forget();
    await button('Unset Main', published('lathe')).click();
    await expectSent([
      state('m.room.canonical_alias', {
        alt_aliases: [address('lathe'), address('shop'), address('tools')],
      }),
    ]);
  });

  await check('Local addresses are added, published, taken back and deleted', async () => {
    await opened({
      addresses: [address('shop'), address('tools')],
      state: [['m.room.canonical_alias', '', { alias: address('shop'), 'org.example.note': 1 }]],
    });
    await localAddresses();
    await addAddress('  metal works ');
    await harness.until(async () => (await traffic()).length === 2);
    assert.deepEqual(await traffic(), [
      ['PUT', addressPath('metal-works'), { room_id: ROOM }],
      ['GET', ADDRESSES],
    ]);
    await shows(address('metal-works'));
    await settled();
    await forget();
    await addAddress('   ');
    await settled();
    assert.deepEqual(await sent(), []);

    await pickAddress('tools');
    await pickAddress('metal-works');
    await button('Publish').click();
    await harness.until(async () => (await sent()).length === 1);
    await settled();
    assert.deepEqual(await traffic(), [
      readState('m.room.canonical_alias'),
      state('m.room.canonical_alias', {
        alias: address('shop'),
        'org.example.note': 1,
        alt_aliases: [address('tools'), address('metal-works')],
      }),
    ]);
    await forget();

    await pickAddress('tools');
    await button('Unpublish').click();
    await expectSent([
      state('m.room.canonical_alias', {
        alias: address('shop'),
        'org.example.note': 1,
        alt_aliases: [address('metal-works')],
      }),
    ]);

    await pickAddress('tools');
    await pickAddress('metal-works');
    await button('Delete').click();
    await harness.until(async () => (await traffic()).length === 4);
    await settled();
    assert.deepEqual(await traffic(), [
      ['DELETE', addressPath('tools')],
      ['GET', ADDRESSES],
      ['DELETE', addressPath('metal-works')],
      ['GET', ADDRESSES],
    ]);
  });

  await check('An address in use says so and keeps what was typed', async () => {
    await opened();
    await localAddresses();
    await fail(`PUT directory/room/${address('taken')}`, 'Room alias already exists', 409);
    await addAddress('taken');
    await shows('Address is already in use!');
    assert.equal(await page.locator('input[name="aliasInput"]').inputValue(), 'taken');
  });

  await check('An upgrade asks for the version picked, once', async () => {
    await opened();
    await upgrade.open();
    await shows('This action is irreversible!');
    await upgrade.version('11', '10');
    await upgrade.confirm();
    await expectSent([['POST', `${API}/rooms/${room}/upgrade`, { new_version: '10' }]]);
    await upgrade.closed();
  });

  await check('A refused upgrade keeps the dialog; founders go with version 12', async () => {
    await opened({ version: '12', creators: [ME, '@kim:example.org'], levels: {} });
    await upgrade.open();
    await upgrade.version('11', '12');
    await fail(`POST rooms/${ROOM}/upgrade`, 'You may not upgrade this room');
    await upgrade.confirm();
    await page.getByRole('alert').getByText('You may not upgrade this room').waitFor();
    await settled();
    await heal();
    await forget();
    await upgrade.confirm();
    await expectSent([
      [
        'POST',
        `${API}/rooms/${room}/upgrade`,
        { new_version: '12', additional_creators: ['@kim:example.org'] },
      ],
    ]);
    await upgrade.closed();
  });

  await check('A space has access, directory, addresses and upgrade, and no more', async () => {
    await opened({ space: true, prefetch: 'always' });
    for (const title of ['Message History Visibility', 'Room Encryption', 'Pre-fetch media']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await page.getByText(title, { exact: true }).count(), 0, title);
    }
    await access('Invite Only', 'Public', 'Space Access');
    await expectSent([state('m.room.join_rules', { join_rule: 'public' })]);
    await upgrade.open();
    await upgrade.confirm('Space');
    await expectSent([['POST', `${API}/rooms/${room}/upgrade`, { new_version: '11' }]]);
  });

  console.log('Room general settings: what each control sends passed.');
});
