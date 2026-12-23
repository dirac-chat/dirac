// What the developer tools and the search index of a room's settings send,
// and what the list of members keeps on the device.

import assert from 'node:assert/strict';
import { API, ME, ROOM, enc, withRoomOptions } from './support/roomOptions.mjs';

const TOOLS = { settings: { developerTools: true } };
const ENCRYPTED = ['m.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' }];

await withRoomOptions(async (harness) => {
  const {
    page,
    mount,
    settled,
    sent,
    traffic,
    forget,
    expectSent,
    check,
    fail,
    heal,
    until,
    stored,
  } = harness;

  // Where the controls are.
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const setting = (title) => page.getByText(title, { exact: true }).locator('xpath=../..');
  const shows = (text) => page.getByText(text, { exact: true }).first().waitFor();
  const expand = (list) => button('Expand', setting(list)).click();
  /** A row of the lists: an event type, a state key or "Add New". */
  const row = (text) => page.getByText(text, { exact: true }).last();
  const editor = {
    type: () => page.locator('input[name="typeInput"]'),
    stateKey: () => page.locator('input[name="stateKeyInput"]'),
    content: () => page.locator('textarea[name="contentTextArea"]'),
    send: () => button('Send').click(),
    save: () => button('Save').click(),
    edit: () => button('Edit').click(),
    cancel: () => button('Cancel').click(),
    closed: () => editor.content().waitFor({ state: 'detached' }),
  };
  const createPack = async (name) => {
    await page.locator('input[name="nameInput"]').fill(name);
    await button('Create').click();
  };
  const toolsSwitch = () => page.getByRole('switch', { name: 'Enable Developer Tools' });
  const backfetching = () =>
    page
      .getByText('Enable continuous backfetching', { exact: true })
      .locator('xpath=..')
      .getByRole('switch');

  const opened = async (section, options = {}) => {
    await mount(options);
    await button(section).click();
    await settled();
    await forget();
  };

  await check('The switch is kept on this device and sends nothing', async () => {
    await opened('Developer Tools');
    assert.equal(await page.getByText('Room State', { exact: true }).count(), 0);
    await toolsSwitch().click();
    await shows('Room State');
    assert.equal((await stored('settings')).developerTools, true);
    await toolsSwitch().click();
    await page.getByText('Room State', { exact: true }).waitFor({ state: 'detached' });
    assert.equal((await stored('settings')).developerTools, false);
    await settled();
    assert.deepEqual(await traffic(), []);
  });

  await check('A message event is sent with the type and content typed', async () => {
    await opened('Developer Tools', TOOLS);
    await button('Compose').click();
    await editor.type().fill('org.example.note');
    await editor.content().fill('{"body": ');
    await editor.send();
    await page.getByText(/^SyntaxError: /).waitFor();
    await editor.content().fill('[1]');
    await editor.send();
    await shows('SyntaxError: Event content must be a JSON object.');
    await settled();
    assert.deepEqual(await sent(), []);
    await editor.content().fill('{"body": "hello", "n": 1}');
    await fail('timeline.sendConfirmed org.example.note', 'Not allowed here');
    await editor.send();
    await page.getByRole('alert').getByText('Not allowed here').waitFor();
    await settled();
    await heal();
    await forget();
    await editor.send();
    await expectSent([
      [
        'timeline.sendConfirmed',
        { roomId: ROOM, eventType: 'org.example.note', content: { body: 'hello', n: 1 } },
      ],
    ]);
    await editor.closed();
  });

  await check('State is read when the list opens, and again after a new event', async () => {
    await opened('Developer Tools', TOOLS);
    await expand('Room State');
    await row('m.room.name').waitFor();
    await settled();
    assert.deepEqual(await traffic(), [['GET', `${API}/rooms/${enc(ROOM)}/state`]]);
    await forget();
    await button('Add New').first().click();
    await editor.type().fill('org.example.shelf');
    await editor.stateKey().fill('left');
    await editor.content().fill('{"tools": 3}');
    await editor.send();
    await editor.closed();
    await row('org.example.shelf').waitFor();
    await settled();
    assert.deepEqual(await traffic(), [
      ['state', ROOM, 'org.example.shelf', 'left', { tools: 3 }],
      ['GET', `${API}/rooms/${enc(ROOM)}/state`],
    ]);
  });

  await check('An event is saved under its own type and key, unchanged never', async () => {
    await opened('Developer Tools', {
      ...TOOLS,
      state: [['org.example.shelf', 'left', { tools: 3 }]],
    });
    await expand('Room State');
    await row('org.example.shelf').click();
    await row('"left"').click();
    await editor.edit();
    await settled();
    await forget();
    await editor.save();
    await settled();
    assert.deepEqual(await sent(), []);
    await editor.content().fill('{"tools": 4}');
    await editor.save();
    await expectSent([['state', ROOM, 'org.example.shelf', 'left', { tools: 4 }]]);
    await editor.closed();
  });

  await check('An event the user may not change has no Edit', async () => {
    await opened('Developer Tools', { ...TOOLS, levels: { users: { [ME]: 0 } } });
    await expand('Room State');
    await row('m.room.name').click();
    await row('Default').click();
    await page.getByText('State Event', { exact: true }).waitFor();
    await settled();
    assert.equal(await button('Edit').count(), 0);
  });

  await check("The room's own account data is written for this room", async () => {
    await opened('Developer Tools', {
      ...TOOLS,
      roomAccountData: { 'org.example.color': { color: 'red' } },
    });
    await expand('Account Data');
    await row('org.example.color').click();
    await editor.edit();
    await editor.save();
    await settled();
    assert.deepEqual(await sent(), []);
    await editor.content().fill('{"color": "blue"}');
    await editor.save();
    await expectSent([['account data', ROOM, 'org.example.color', { color: 'blue' }]]);
    await editor.closed();
    await button('Developer Tools').last().click();
    await row('Add New').click();
    await editor.type().fill(' org.example.size ');
    await editor.content().fill('{"size": 2}');
    await editor.save();
    await expectSent([['account data', ROOM, 'org.example.size', { size: 2 }]]);
  });

  await check('The search index is asked for this room, and forgotten for it', async () => {
    await opened('Search Index', {
      state: [ENCRYPTED],
      index: { messages: 12, picked: false },
    });
    await shows('12 messages indexed');
    await backfetching().click();
    await expectSent([['search.pickRoom', { roomId: ROOM, picked: true }]]);
    await until(async () => (await backfetching().getAttribute('aria-checked')) === 'true');
    await backfetching().click();
    await expectSent([['search.pickRoom', { roomId: ROOM, picked: false }]]);
    await fail('search.pickRoom', 'the room timeline is not ready');
    await backfetching().click();
    await shows('the room timeline is not ready');
    await settled();
    await forget();
    await button('Delete index').click();
    await expectSent([['search.forgetRoom', { roomId: ROOM }]]);
    await shows('Not indexed yet');
    assert.equal(await button('Delete index').count(), 0);
  });

  await check('A new pack is an event of the room, under a key of its own', async () => {
    const type = 'im.ponies.room_emotes';
    await opened('Emojis & Stickers', { state: [[type, 'Cats', { images: {} }]] });
    await createPack('  Night  shift ');
    await expectSent([
      ['state', ROOM, type, 'Night--shift', { pack: { display_name: 'Night  shift' } }],
    ]);
    await createPack('Cats');
    await expectSent([['state', ROOM, type, 'Cats1', { pack: { display_name: 'Cats' } }]]);
    await opened('Emojis & Stickers', {
      levels: { users: { [ME]: 50 }, events: { [type]: 100 } },
    });
    assert.equal(await page.getByText('New Pack', { exact: true }).count(), 0);
  });

  await check('The order of the members is kept on this device', async () => {
    await opened('Members');
    await button('A to Z').click();
    await button('Newest').click();
    await button('Newest').waitFor();
    assert.equal((await stored('settings')).memberSortFilterIndex, 2);
    await settled();
    assert.deepEqual(await traffic(), []);
  });

  console.log('Developer tools, search index and member order: what is sent and kept passed.');
});
