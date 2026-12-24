import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';
import {
  eventually,
  openValues,
  sent,
  storedItem,
  storedSettings,
} from './support/settingsValues.mjs';

const origin = process.env.SETTINGS_VALUES_TEST_URL ?? 'http://127.0.0.1:8095';

// --- Finding the controls: all that knows how the settings are laid out. ---

const button = (page, name) => page.getByRole('button', { name, exact: true });

/** The smallest part of the page that holds both a title and a control of a role. */
const partOf = (page, title, role) =>
  page
    .locator('div')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByRole(role) })
    .last();

/** The switch of the setting called `title`. */
const switchOf = (page, title) => partOf(page, title, 'switch').getByRole('switch').first();

/** Chooses `option` in the `nth` list of the setting called `title`. */
const choose = async (page, title, option, nth = 0) => {
  const buttons = page.locator('button');
  const before = await buttons.count();
  await partOf(page, title, 'button').getByRole('button').nth(nth).click();
  await buttons.nth(before).waitFor();
  const list = buttons.last().locator('xpath=..');
  const shown = await list.elementHandle();
  await list.getByRole('button', { name: option, exact: true }).click();
  await shown.waitForElementState('hidden');
};

/** The display name's field and button. */
const displayName = (page) => {
  const form = page.locator('form').filter({ has: page.locator('[name="displayNameInput"]') });
  return {
    field: form.locator('[name="displayNameInput"]'),
    save: form.getByRole('button', { name: 'Save' }),
  };
};

/** The profile picture's buttons, and the question before it is removed. */
const picture = (page) => ({
  upload: button(page, 'Upload'),
  remove: button(page, 'Remove').first(),
  question: page.getByText('Are you sure you want to remove profile avatar?'),
  confirm: button(page, 'Remove').last(),
});

/** Opens one of the account's two lists of users. */
const openList = (page, name) => page.getByRole('tab', { name, exact: true }).click();

/** The field for a user's ID that the button called `name` takes, and what is listed. */
const users = (page, name) => {
  const form = page
    .locator('form')
    .filter({ has: page.locator('[name="userIdInput"]') })
    .filter({ has: page.getByRole('button', { name, exact: true }) });
  return {
    field: form.locator('[name="userIdInput"]'),
    add: form.getByRole('button', { name, exact: true }),
    listed: (userId) => page.getByRole('button', { name: userId, exact: true }),
  };
};

/** The switch that shares what a page has with the account's other devices. */
const syncSwitch = (page) => switchOf(page, 'Sync Across Devices');

/** What the search settings offer for one room of the index. */
const indexedRoom = (page, roomId) => ({
  fetching: switchOf(page, roomId),
  remove: partOf(page, roomId, 'switch').getByRole('button', { name: /Delete/ }),
});

/** The developer tools' account data: its entries, and the editor of one. */
const accountData = (page) => ({
  expand: button(page, 'Expand'),
  add: button(page, 'Add New'),
  entry: (type) => button(page, type),
  edit: button(page, 'Edit'),
  type: page.locator('[name="typeInput"]'),
  content: page.locator('[name="contentTextArea"]'),
  save: button(page, 'Save'),
});

/** Logging out, and its question. */
const logout = (page) => ({
  ask: button(page, 'Logout').first(),
  confirm: page.getByTestId('logout-dialog').getByRole('button', { name: 'Logout' }),
  cancel: page.getByTestId('logout-dialog').getByRole('button', { name: 'Cancel' }),
});

/** Deleting the account: the button on the page and what its dialog has. */
const deletion = (page) => {
  const dialog = page.getByTestId('delete-account-dialog');
  return {
    ask: page.getByTestId('delete-account'),
    dialog,
    erase: page.getByTestId('delete-account-erase'),
    confirm: dialog.getByRole('button', { name: 'Delete Account' }),
    askAgain: dialog.getByRole('button', { name: 'Ask Again' }),
    checkAgain: dialog.getByRole('button', { name: 'Check Again' }),
    toPage: dialog.getByRole('button', { name: /^Continue on / }),
  };
};

// --- What is sent. ---

const HIDDEN_MEDIA = 'chat.dirac.hidden_media';
const ROOM_NOTIFICATIONS = 'chat.dirac.room_notifications';
const THREEPIDS = { method: 'GET', path: '/_matrix/client/v3/account/3pid' };
const PUSHERS = { method: 'GET', path: '/_matrix/client/v3/pushers' };
const SET_PUSHER = '/_matrix/client/v3/pushers/set';
const GB = 1024 ** 3;
const MB = 1024 ** 2;

const browser = await openHarnessBrowser(process.env.SETTINGS_VALUES_TEST_BROWSER ?? 'msedge');
const open = (options) => openValues(browser, origin, options);
const isOn = (control) => control.getAttribute('aria-checked');
/** Waits until exactly these commands of the given kinds were sent, in this order. */
const sends = (page, methods, expected, message) =>
  eventually(() => sent(page, ...methods), expected, message);
const fail = (page, method, reason) =>
  page.evaluate(([name, words]) => window.settingsHarness.fail(name, words), [method, reason]);
const hold = (page, method) => page.evaluate((name) => window.settingsHarness.hold(name), method);
const release = (page, method) =>
  page.evaluate((name) => window.settingsHarness.release(name), method);
const elsewhere = (page, type, content) =>
  page.evaluate(
    ([name, data]) => window.settingsHarness.setAccountData(name, data),
    [type, content]
  );

/** A PNG of one pixel. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

try {
  // --- The account page reads, and changes nothing by being open.
  {
    const { page, done } = await open({
      page: 'AccountPage',
      setup: { emails: ['me@example.org', 'also@example.org'] },
    });
    await page.getByText('me@example.org', { exact: true }).waitFor();
    await page.getByText('also@example.org', { exact: true }).waitFor();
    const calls = await page.evaluate(() => window.mockBackend.calls());
    assert.deepEqual(
      calls.map(({ method, params }) => [method, params]).sort(),
      [
        ['profile.refresh', {}],
        ['raw.request', THREEPIDS],
      ],
      'what opening the account page asks'
    );
    await done();
  }

  // --- Display name.
  {
    const { page, done } = await open({ page: 'AccountPage' });
    const { field, save } = displayName(page);
    const methods = ['profile.setDisplayName'];
    assert.equal(await field.inputValue(), 'Me');
    assert.ok(await save.isDisabled(), 'nothing to save');
    await field.fill('New name');
    await sends(page, methods, [], 'a name only typed');
    await field.fill('');
    await save.click();
    await sends(page, methods, [], 'an empty name');
    // Refused: what was typed stays, and can be sent again.
    await fail(page, 'profile.setDisplayName', 'Not now');
    await field.fill('New name');
    await save.click();
    await sends(page, methods, [['profile.setDisplayName', { displayName: 'New name' }]]);
    await eventually(() => save.isEnabled(), true);
    assert.equal(await field.inputValue(), 'New name');
    await fail(page, 'profile.setDisplayName');
    // Sent once, however often it is asked for meanwhile.
    await hold(page, 'profile.setDisplayName');
    await field.press('Enter');
    await field.press('Enter');
    await eventually(() => save.isDisabled(), true);
    await release(page, 'profile.setDisplayName');
    await eventually(() => field.isEditable(), true);
    await eventually(() => save.isDisabled(), true, 'saved');
    assert.equal((await sent(page, ...methods)).length, 2);
    // Changed on another device.
    await page.evaluate(() => window.settingsHarness.changeAccount({ displayName: 'Elsewhere' }));
    await eventually(() => field.inputValue(), 'Elsewhere');
    await done();
  }

  // --- Profile picture: uploaded first, then set; removed after a question.
  {
    const { page, done } = await open({
      page: 'AccountPage',
      stored: { settings: { optimizeAvatars: false } },
    });
    const methods = ['media.upload', 'profile.setAvatar'];
    const { upload, remove, question, confirm } = picture(page);
    assert.equal(await button(page, 'Remove').count(), 0, 'no picture to remove');
    const chooser = page.waitForEvent('filechooser');
    await upload.click();
    await (await chooser).setFiles({ name: 'me.png', mimeType: 'image/png', buffer: PIXEL });
    await remove.waitFor();
    const [uploaded, set, ...more] = await sent(page, ...methods);
    assert.deepEqual(more, []);
    assert.equal(uploaded[0], 'media.upload');
    assert.equal(uploaded[1].mimeType, 'image/png');
    assert.deepEqual(set, ['profile.setAvatar', { url: `mxc://test/${uploaded[1].file.id}` }]);
    assert.deepEqual(
      (await page.evaluate(() => window.settingsHarness.uploads())).map(({ type, size }) => ({
        type,
        size,
      })),
      [{ type: 'image/png', size: PIXEL.length }],
      'sent as it was picked'
    );

    const sentBefore = 2;
    const since = async () => (await sent(page, ...methods)).slice(sentBefore);
    await remove.click();
    await question.waitFor();
    await page.keyboard.press('Escape');
    await question.waitFor({ state: 'detached' });
    assert.deepEqual(await since(), [], 'the question sent away');
    await fail(page, 'profile.setAvatar', 'Not now');
    await remove.click();
    await confirm.click();
    await page.getByRole('alert').getByText('Not now').waitFor();
    await fail(page, 'profile.setAvatar');
    await confirm.click();
    await question.waitFor({ state: 'detached' });
    await eventually(since, [
      ['profile.setAvatar', {}],
      ['profile.setAvatar', {}],
    ]);
    await done();
  }

  // --- A photo set as the profile picture does not say where it was taken.
  {
    // One made smaller is drawn anew, so this is about one kept as it is.
    const { page, done } = await open({
      page: 'AccountPage',
      stored: { settings: { optimizeAvatars: false } },
    });
    const { upload, remove } = picture(page);
    const chooser = page.waitForEvent('filechooser');
    await upload.click();
    await (await chooser).setFiles(PLACED_PHOTO);
    await remove.waitFor();
    assert.deepEqual(await uploadsTell(page), [{ camera: true, place: false }]);
    await done();
  }

  // --- A homeserver that lets the account change neither.
  {
    const { page, done } = await open({
      page: 'AccountPage',
      setup: {
        avatarUrl: 'mxc://test/mine',
        allowed: {
          'm.set_displayname': { enabled: false },
          'm.set_avatar_url': { enabled: false },
        },
      },
    });
    await displayName(page).field.focus();
    await page.keyboard.type('New name');
    assert.equal(await displayName(page).field.inputValue(), 'Me');
    assert.ok(await picture(page).upload.isDisabled());
    assert.ok(await picture(page).remove.isDisabled());
    await done();
  }

  // --- Blocked users.
  {
    const { page, done } = await open({ page: 'AccountPage' });
    const methods = ['user.ignore', 'user.unignore'];
    const { field, add, listed } = users(page, 'Block');
    await field.fill('somebody');
    await add.click();
    await sends(page, methods, [], 'not a user ID');
    await field.fill('  @bad:test ');
    await add.click();
    await listed('@bad:test').waitFor();
    assert.equal(await field.inputValue(), '');
    await sends(page, methods, [['user.ignore', { userIds: ['@bad:test'] }]]);
    // Blocked on another device.
    await elsewhere(page, 'm.ignored_user_list', {
      ignored_users: { '@bad:test': {}, '@worse:test': {} },
    });
    await listed('@worse:test').click();
    await listed('@worse:test').waitFor({ state: 'detached' });
    await sends(page, methods, [
      ['user.ignore', { userIds: ['@bad:test'] }],
      ['user.unignore', { userIds: ['@worse:test'] }],
    ]);
    assert.ok(await listed('@bad:test').isVisible());
    // Refused: what was typed stays.
    await fail(page, 'user.ignore', 'Not now');
    await field.fill('@third:test');
    await add.click();
    await eventually(async () => (await sent(page, ...methods)).length, 3);
    await eventually(() => add.isEnabled(), true);
    assert.equal(await field.inputValue(), '@third:test');
    await done();
  }

  // --- Users whose media is hidden: kept on the device and in the account.
  {
    const stored = 'hiddenMedia@me:test';
    const { page, done } = await open({
      page: 'AccountPage',
      setup: {
        accountData: { [HIDDEN_MEDIA]: { user_ids: ['@one:test'], room_ids: ['!quiet:test'] } },
      },
    });
    await openList(page, 'Hidden Media Users');
    const { field, add, listed } = users(page, 'Hide Media');
    const methods = ['account.setData'];
    const puts = (...contents) =>
      contents.map(([user_ids, room_ids]) => [
        'account.setData',
        { type: HIDDEN_MEDIA, content: { user_ids, room_ids } },
      ]);
    // A device with nothing of its own takes what the account has.
    await listed('@one:test').waitFor();
    assert.deepEqual(await storedItem(page, stored), ['user:@one:test', 'room:!quiet:test']);
    assert.equal(await storedItem(page, 'hiddenMediaSyncJoined@me:test'), true);
    await sends(page, methods, [], 'taking the account’s lists');
    await field.fill('two');
    await add.click();
    await field.fill(' @two:test ');
    await add.click();
    await listed('@two:test').waitFor();
    await sends(page, methods, puts([['@one:test', '@two:test'], ['!quiet:test']]));
    await listed('@one:test').click();
    const both = puts(
      [['@one:test', '@two:test'], ['!quiet:test']],
      [['@two:test'], ['!quiet:test']]
    );
    await sends(page, methods, both);
    assert.deepEqual(
      [...(await storedItem(page, stored))].sort(),
      ['room:!quiet:test', 'user:@two:test'],
      'stored too'
    );
    // Another device's change is taken, and not sent back.
    await elsewhere(page, HIDDEN_MEDIA, { user_ids: ['@three:test'], room_ids: [] });
    await listed('@three:test').waitFor();
    await listed('@two:test').waitFor({ state: 'detached' });
    assert.deepEqual(await storedItem(page, stored), ['user:@three:test']);

    // Turned off: asked first, then nothing goes either way.
    const share = syncSwitch(page);
    await share.click();
    await button(page, 'Keep current lists').waitFor();
    await page.keyboard.press('Escape');
    await button(page, 'Keep current lists').waitFor({ state: 'detached' });
    assert.equal(await isOn(share), 'true', 'the question sent away');
    await share.click();
    await button(page, 'Keep current lists').click();
    await eventually(() => isOn(share), 'false');
    assert.equal((await storedSettings(page)).syncHiddenMediaLists, false);
    await field.fill('@here:test');
    await add.click();
    await listed('@here:test').waitFor();
    await elsewhere(page, HIDDEN_MEDIA, { user_ids: ['@there:test'], room_ids: [] });
    assert.deepEqual(await storedItem(page, stored), ['user:@three:test', 'user:@here:test']);
    await sends(page, methods, both, 'nothing is sent while it is off');

    // On again with this device's lists: refused changes nothing, then sent.
    await share.click();
    await fail(page, 'account.setData', 'Not now');
    await button(page, 'Keep this device’s lists').click();
    await page.getByText('Couldn’t reach your homeserver.').waitFor();
    assert.equal((await storedSettings(page)).syncHiddenMediaLists, false);
    await fail(page, 'account.setData');
    await button(page, 'Keep this device’s lists').click();
    await eventually(() => isOn(share), 'true');
    assert.equal((await storedSettings(page)).syncHiddenMediaLists, true);
    // Refused once and sent once; once more if the account did not say so yet.
    const again = (await sent(page, ...methods)).slice(2);
    assert.ok(again.length === 2 || again.length === 3, `sent ${again.length} times`);
    again.forEach(([, { content }]) =>
      assert.deepEqual(content, { user_ids: ['@three:test', '@here:test'], room_ids: [] })
    );

    // Off with nothing kept, then on: there is nothing to ask, and the
    // account's lists are taken.
    await share.click();
    await button(page, 'Start fresh').click();
    await listed('@here:test').waitFor({ state: 'detached' });
    assert.deepEqual(await storedItem(page, stored), []);
    await share.click();
    await listed('@here:test').waitFor();
    assert.equal(await isOn(share), 'true');
    assert.equal(
      (await sent(page, ...methods)).length,
      2 + again.length,
      'the account keeps what it had'
    );
    await done();
  }

  // --- The same with the account's lists chosen over this device's.
  {
    const { page, done } = await open({
      page: 'AccountPage',
      stored: {
        settings: { syncHiddenMediaLists: false },
        'hiddenMedia@me:test': ['user:@here:test'],
      },
      setup: { accountData: { [HIDDEN_MEDIA]: { user_ids: ['@there:test'], room_ids: [] } } },
    });
    await openList(page, 'Hidden Media Users');
    await users(page, 'Hide Media').listed('@here:test').waitFor();
    await syncSwitch(page).click();
    await button(page, 'Use account lists').click();
    await users(page, 'Hide Media').listed('@there:test').waitFor();
    assert.deepEqual(await storedItem(page, 'hiddenMedia@me:test'), ['user:@there:test']);
    assert.equal((await storedSettings(page)).syncHiddenMediaLists, true);
    await sends(page, ['account.setData'], []);
    await done();
  }

  // --- Email notifications.
  {
    const { page, done } = await open({
      page: 'NotificationPage',
      setup: { emails: ['me@example.org'] },
    });
    const control = switchOf(page, 'Email Notification');
    await control.waitFor();
    assert.equal(await isOn(control), 'false');
    await sends(
      page,
      ['raw.request'],
      [
        ['raw.request', THREEPIDS],
        ['raw.request', PUSHERS],
      ]
    );
    const since = async (count) => (await sent(page, 'raw.request')).slice(count);
    await control.click();
    await eventually(() => isOn(control), 'true');
    assert.deepEqual(await since(2), [
      [
        'raw.request',
        {
          method: 'POST',
          path: SET_PUSHER,
          body: {
            pushkey: 'me@example.org',
            app_id: 'm.email',
            kind: 'email',
            app_display_name: 'Email Notifications',
            device_display_name: 'me@example.org',
            lang: 'en',
            data: { brand: 'Dirac' },
            append: true,
          },
        },
      ],
      ['raw.request', THREEPIDS],
      ['raw.request', PUSHERS],
    ]);
    await control.click();
    await eventually(() => isOn(control), 'false');
    assert.deepEqual((await since(5))[0], [
      'raw.request',
      {
        method: 'POST',
        path: SET_PUSHER,
        body: { pushkey: 'me@example.org', app_id: 'm.email', kind: null },
      },
    ]);
    await fail(page, 'raw.request', 'Not now');
    await control.click();
    await page.getByText('Could not update email notifications.').waitFor();
    assert.equal(await isOn(control), 'false');
    await done();
  }
  {
    // The address that gets them already is the one shown.
    const { page, done } = await open({
      page: 'NotificationPage',
      setup: {
        emails: ['first@example.org', 'second@example.org'],
        pushers: [{ app_id: 'm.email', pushkey: 'second@example.org', kind: 'email' }],
      },
    });
    await page.getByText('Send notification to your email. ("second@example.org")').waitFor();
    assert.equal(await isOn(switchOf(page, 'Email Notification')), 'true');
    await done();
  }
  {
    const { page, done } = await open({ page: 'NotificationPage' });
    await page.getByText('Your account does not have any email attached.').waitFor();
    await sends(page, ['raw.request'], [['raw.request', THREEPIDS]]);
    await done();
  }

  // --- Users whose mentions are blocked.
  {
    const { page, done } = await open({ page: 'NotificationPage' });
    const methods = ['notifications.setBlockedMention'];
    const { field, add, listed } = users(page, 'Block');
    await field.fill('somebody');
    await add.click();
    await page.getByText('Enter a Matrix user ID like @user:server.').waitFor();
    await sends(page, methods, []);
    await fail(page, 'notifications.setBlockedMention', 'Not now');
    await field.fill(' @loud:test ');
    await add.click();
    await page.getByText('Not now', { exact: true }).waitFor();
    await fail(page, 'notifications.setBlockedMention');
    await add.click();
    await listed('@loud:test').click();
    await listed('@loud:test').waitFor({ state: 'detached' });
    const block = ['notifications.setBlockedMention', { userId: '@loud:test', blocked: true }];
    await sends(page, methods, [
      block,
      block,
      ['notifications.setBlockedMention', { userId: '@loud:test', blocked: false }],
    ]);
    await done();
  }

  // --- The rooms' own notification settings: what goes to the account when
  // this device's replace them, and in which order.
  {
    const methods = ['account.setData', 'notifications.muteRoom'];
    const { page, done } = await open({
      page: 'NotificationPage',
      stored: {
        settings: { syncRoomNotificationOverrides: false },
        'roomNotificationOverrides@me:test': {
          '!loud:test': { regularMessages: 'notify_loud', suppressAtRoom: true },
          '!pings:test': { specialMessages: 'show_ping' },
          '!mute:test': { muted: true },
        },
      },
      setup: {
        accountData: {
          [ROOM_NOTIFICATIONS]: { kept: 'as it is', rooms: { '!old:test': { regular: 'ignore' } } },
          'm.push_rules': {
            global: {
              override: [
                {
                  rule_id: '!was-muted:test',
                  enabled: true,
                  default: false,
                  actions: [],
                  conditions: [{ kind: 'event_match', key: 'room_id', pattern: '!was-muted:test' }],
                },
              ],
            },
          },
        },
      },
    });
    await page.getByText('3 rooms have custom notification settings').waitFor();
    const share = syncSwitch(page);
    await sends(page, methods, [], 'while it is off');
    await share.click();
    await page.getByText(/This device has custom notification settings for 3 rooms/).waitFor();
    await button(page, 'Keep this device’s settings').click();
    await eventually(() => isOn(share), 'true');
    assert.equal((await storedSettings(page)).syncRoomNotificationOverrides, true);
    assert.equal(await storedItem(page, 'roomNotificationsSyncJoined@me:test'), true);
    assert.deepEqual((await sent(page, ...methods)).slice(0, 3), [
      [
        'account.setData',
        {
          type: ROOM_NOTIFICATIONS,
          content: {
            kept: 'as it is',
            rooms: {
              '!loud:test': { regular: 'notify_loud', suppress_at_room: true },
              '!pings:test': { special: 'show_ping' },
            },
          },
        },
      ],
      ['notifications.muteRoom', { roomId: '!mute:test', muted: true }],
      ['notifications.muteRoom', { roomId: '!was-muted:test', muted: false }],
    ]);
    // Leaving with nothing kept clears this device only.
    const before = (await sent(page, ...methods)).length;
    await share.click();
    await button(page, 'Start fresh').click();
    await page.getByText('No rooms have custom notification settings').waitFor();
    assert.deepEqual(await storedItem(page, 'roomNotificationOverrides@me:test'), {});
    assert.equal((await sent(page, ...methods)).length, before);
    await done();
  }

  // --- The search index.
  {
    const methods = ['search.setIndexing', 'search.pickRoom', 'search.forgetRoom', 'search.reset'];
    const { page, done } = await open({
      page: 'SearchPage',
      stored: { settings: { developerTools: true } },
    });
    const room = indexedRoom(page, '!indexed:test');
    const expected = [];
    const after = async (method, params) => {
      expected.push([method, params]);
      await sends(page, methods, expected);
    };
    await room.fetching.click();
    await after('search.pickRoom', { roomId: '!indexed:test', picked: true });
    await eventually(() => isOn(room.fetching), 'true');
    await room.fetching.click();
    await after('search.pickRoom', { roomId: '!indexed:test', picked: false });
    await button(page, 'Index a Room').click();
    await page.getByPlaceholder('Search encrypted rooms and DMs…').fill('Other');
    await page.getByRole('button', { name: /Other room/ }).click();
    await after('search.pickRoom', { roomId: '!other:test', picked: true });
    await room.remove.click();
    await after('search.forgetRoom', { roomId: '!indexed:test' });
    await button(page, 'Reset Search Index').click();
    await after('search.reset', { keepPicks: true });
    await button(page, 'Delete Search DB').click();
    await after('search.reset', { keepPicks: false });
    const indexing = switchOf(page, 'Encrypted Room Search Index');
    await indexing.click();
    await after('search.setIndexing', { enabled: false, onlyIfUnset: false });
    await eventually(() => isOn(indexing), 'false');
    await indexing.click();
    await after('search.setIndexing', { enabled: true, onlyIfUnset: false });
    await done();
  }
  {
    // One that cannot be opened is made again, with the rooms picked.
    const { page, done } = await open({
      page: 'SearchPage',
      setup: { index: { unavailable: 'unreadable' } },
    });
    await button(page, 'Delete and Make Again').click();
    await sends(page, ['search.reset'], [['search.reset', { keepPicks: true }]]);
    await done();
  }

  // --- Media fetched ahead: every change sends all of its settings.
  for (const mobile of [false, true]) {
    const { page, done } = await open({
      page: 'MediaUploadsPage',
      mobile,
      setup: { capabilities: ['mediaPrefetch'] },
    });
    const methods = ['prefetch.setSettings'];
    /** @type {Record<string, unknown>} */
    let settings = {
      enabled: false,
      pictureStorage: 5 * GB,
      pictureLimit: 20 * MB,
      videos: false,
      videoLimit: 100 * MB,
      videoStorage: 5 * GB,
      networkPeriod: 'day',
      largePublicRooms: false,
    };
    const expected = [];
    const after = async (change) => {
      settings = { ...settings, ...change };
      Object.keys(settings).forEach((key) => {
        if (settings[key] === undefined) delete settings[key];
      });
      expected.push(['prefetch.setSettings', settings]);
      await sends(page, methods, expected);
    };
    await switchOf(page, 'Pre-fetch media').click();
    await after({ enabled: true });
    for (const n of [1, 2, 5, 10, 20, 50]) {
      await choose(page, 'Storage for pictures', `${n} GB`);
      await after({ pictureStorage: n * GB });
    }
    for (const n of [5, 10, 20, 50]) {
      await choose(page, 'Largest picture', `${n} MB`);
      await after({ pictureLimit: n * MB });
    }
    await choose(page, 'Largest picture', 'No limit');
    await after({ pictureLimit: undefined });
    for (const n of [1, 5, 20, 50, 100]) {
      await choose(page, 'Network limit', `${n} GB`);
      await after({ networkLimit: n * GB });
    }
    await choose(page, 'Network limit', 'No limit');
    await after({ networkLimit: undefined });
    for (const [name, networkPeriod] of [
      ['per hour', 'hour'],
      ['per week', 'week'],
      ['per month', 'month'],
      ['per day', 'day'],
    ]) {
      await choose(page, 'Network limit', name, 1);
      await after({ networkPeriod });
    }
    await switchOf(page, 'Videos').click();
    await after({ videos: true });
    for (const n of [20, 50, 100, 200, 500]) {
      await choose(page, 'Largest video', `${n} MB`);
      await after({ videoLimit: n * MB });
    }
    for (const n of [1, 2, 5, 10, 20]) {
      await choose(page, 'Storage for videos', `${n} GB`);
      await after({ videoStorage: n * GB });
    }
    await switchOf(page, 'Large public rooms').click();
    await after({ largePublicRooms: true });
    // Refused: what holds is shown again, and why.
    await fail(page, 'prefetch.setSettings', 'Disk is full');
    await switchOf(page, 'Large public rooms').click();
    await page.getByText('Disk is full', { exact: true }).waitFor();
    await eventually(() => isOn(switchOf(page, 'Large public rooms')), 'true');
    await button(page, 'Clear').click();
    await sends(page, ['prefetch.clear'], [['prefetch.clear', {}]]);
    await done();
  }

  // --- Developer tools: the account's data, one entry at a time.
  {
    const methods = ['account.setData'];
    const { page, done } = await open({
      page: 'DeveloperToolsPage',
      stored: { settings: { developerTools: true } },
      setup: { accountData: { 'org.example.mine': { a: 1 } } },
    });
    const { expand, add, entry, edit, type, content, save } = accountData(page);
    await expand.click();
    await add.click();
    await type.fill(' org.example.new ');
    for (const refused of ['{"a":', '[1]', '"text"']) {
      await content.fill(refused);
      await save.click();
      await page.getByText(/^SyntaxError: /).waitFor();
    }
    await sends(page, methods, [], 'not a JSON object');
    await content.fill('{"b": [2]}');
    await save.click();
    const first = ['account.setData', { type: 'org.example.new', content: { b: [2] } }];
    await sends(page, methods, [first]);
    await button(page, 'Developer Tools').last().click();
    await entry('org.example.new').waitFor();
    await entry('org.example.mine').click();
    await edit.click();
    assert.equal(await type.isEditable(), false, 'an entry keeps its type');
    await content.fill('{"a": 2}');
    await fail(page, 'account.setData', 'Not now');
    await save.click();
    await page.getByText('Not now', { exact: true }).waitFor();
    await fail(page, 'account.setData');
    await save.click();
    const second = ['account.setData', { type: 'org.example.mine', content: { a: 2 } }];
    await sends(page, methods, [first, second, second]);
    await done();
  }

  // --- Clearing the cache.
  {
    const { page, done } = await open({ page: 'AboutPage' });
    await fail(page, 'account.clearCache', 'A file is being uploaded');
    await button(page, 'Clear Cache').click();
    await page
      .getByText('Could not clear the cache: A file is being uploaded', { exact: true })
      .waitFor();
    assert.equal(await page.getByTestId('settings-state').textContent(), 'open');
    await fail(page, 'account.clearCache');
    await button(page, 'Clear Cache').click();
    await eventually(() => page.getByTestId('settings-state').textContent(), 'closed');
    await sends(
      page,
      ['account.clearCache'],
      [
        ['account.clearCache', {}],
        ['account.clearCache', {}],
      ]
    );
    await done();
  }

  // --- Logging out: this sign-in, after a question.
  {
    const { page, done } = await open({ page: 'GeneralPage' });
    const { ask, confirm, cancel } = logout(page);
    const methods = ['accounts.remove'];
    await ask.click();
    await cancel.click();
    await confirm.waitFor({ state: 'detached' });
    await sends(page, methods, [], 'canceled');
    await fail(page, 'accounts.remove', 'Not now');
    await ask.click();
    await confirm.click();
    await page.getByText('Failed to logout! Not now').waitFor();
    await fail(page, 'accounts.remove');
    await confirm.click();
    const removal = [
      'accounts.remove',
      { account: 'pending:slot-1', reason: 'user', signIn: 'sign-in-1' },
    ];
    await sends(page, methods, [removal, removal]);
    await done();
  }

  // --- Logging out with message keys that did not reach the backup: said, and
  // said again once they did, without the buttons moving away.
  {
    const { page, done } = await open({ page: 'GeneralPage' });
    const { ask, confirm, cancel } = logout(page);
    const change = (backup) =>
      page.evaluate((next) => window.settingsHarness.changeKeyBackup(next), backup);
    const notSaved = page.getByText('Message Keys Not Saved Yet');
    const saved = page.getByText('Message Keys Saved');
    await ask.click();
    await confirm.waitFor();
    assert.equal(await notSaved.count(), 0, 'nothing waits');
    await cancel.click();
    await change({ uploadFailed: true });
    await ask.click();
    await notSaved.waitFor();
    await change({ uploadFailed: false, waiting: 40 });
    assert.equal(await notSaved.count(), 1, 'some still wait');
    await change({ waiting: 0 });
    await saved.waitFor();
    assert.equal(await notSaved.count(), 0);
    await change({ backupAvailable: false });
    await page.getByText('No Message Backup').waitFor();
    // Another device may have them as well: nobody asked it.
    const only = page.getByText('The keys of your encrypted messages may be only on this device.');
    assert.equal(await only.count(), 1, 'what is not known is not claimed');
    await done();
  }

  // --- Logging out right after writing: the last keys go to the backup as the
  // dialog opens, logging out waits for them, and what is left is said first.
  {
    const { page, done } = await open({ page: 'GeneralPage' });
    const { ask, confirm, cancel } = logout(page);
    const harness = (name, ...args) =>
      page.evaluate(([method, given]) => window.settingsHarness[method](...given), [name, args]);
    const removed = async () => (await sent(page, 'accounts.remove')).length;
    const backUps = async () => (await sent(page, 'crypto.backUpKeys')).length;
    const waits = page.getByText('Saving the last keys of your encrypted messages…');
    // Keys wait that nobody was told of yet, and the homeserver is slow.
    await harness('hold', 'crypto.backUpKeys');
    await harness('leaveKeys', 3);
    await ask.click();
    await confirm.waitFor();
    // The upload starts as the dialog opens.
    await eventually(async () => (await backUps()) > 0, true);
    await confirm.click();
    await waits.waitFor();
    // Canceled while it waits, nothing logs out later.
    await cancel.click();
    await confirm.waitFor({ state: 'detached' });
    await harness('release', 'crypto.backUpKeys');
    await eventually(() => page.evaluate(() => window.settingsHarness.keysWaiting()), 3);
    assert.equal(await removed(), 0, 'canceled');

    // What is left is said, with its number, and the next press goes ahead.
    await harness('changeKeyBackup', { waiting: 0 });
    await harness('hold', 'crypto.backUpKeys');
    await ask.click();
    await confirm.click();
    await waits.waitFor();
    await harness('release', 'crypto.backUpKeys');
    await page.getByText('3 keys of your encrypted messages have not reached').waitFor();
    assert.equal(await removed(), 0, 'told first');
    await fail(page, 'accounts.remove', 'Not now');
    await confirm.click();
    await eventually(removed, 1);
    await cancel.click();

    // Not known: said as well.
    await harness('leaveKeys', undefined);
    await harness('changeKeyBackup', { waiting: 0 });
    await fail(page, 'crypto.backUpKeys', 'No answer');
    await ask.click();
    await confirm.click();
    await page.getByText('Message Keys Not Checked').waitFor();
    assert.equal(await removed(), 1);
    await cancel.click();

    // Nothing is left: one press logs out.
    await fail(page, 'crypto.backUpKeys');
    await ask.click();
    await confirm.click();
    await eventually(removed, 2);
    await done();
  }

  // --- Deleting the account: asked once more, with the messages or without.
  for (const erase of [false, true]) {
    const { page, done } = await open({
      page: 'AccountPage',
      setup: { deletion: { t: 'refused', reason: 'Ask the admins' } },
    });
    const controls = deletion(page);
    const methods = ['account.deactivate', 'account.deletionCheck', 'accounts.remove'];
    await controls.ask.click();
    await controls.confirm.waitFor();
    await sends(page, methods, [], 'asked only');
    if (erase) await controls.erase.click();
    await controls.confirm.click();
    await page.getByText('Your homeserver said: Ask the admins', { exact: true }).waitFor();
    await sends(page, methods, [['account.deactivate', { erase }]]);
    // Asking again starts over with the question.
    await controls.askAgain.click();
    await controls.confirm.waitFor();
    assert.equal((await sent(page, ...methods)).length, 1);
    await done();
  }
  {
    // No answer came: Dirac looks again when told, and asks nothing by itself.
    const { page, done } = await open({
      page: 'AccountPage',
      setup: { deletion: { t: 'unknown', look: 'unreachable' } },
    });
    const controls = deletion(page);
    await controls.ask.click();
    await controls.confirm.click();
    await controls.checkAgain.click();
    await page.getByText(/the account was still there/).waitFor();
    await sends(
      page,
      ['account.deactivate', 'account.deletionCheck'],
      [
        ['account.deactivate', { erase: false }],
        ['account.deletionCheck', {}],
      ]
    );
    await done();
  }
  {
    // A homeserver whose provider deletes accounts on a page: noted as opened
    // before it opens.
    const { page, context, done } = await open({
      page: 'AccountPage',
      setup: { deletionPage: 'https://accounts.example.org/delete' },
      prepare: (shared) =>
        shared.route('https://accounts.example.org/**', (route) =>
          route.fulfill({ contentType: 'text/html', body: 'The page' })
        ),
    });
    const controls = deletion(page);
    await controls.ask.click();
    await controls.confirm.click();
    await controls.toPage.waitFor();
    const methods = ['account.deactivate', 'devices.accountManagement', 'account.notePageDeletion'];
    const asked = [
      ['account.deactivate', { erase: false }],
      ['devices.accountManagement', { deviceIds: [] }],
    ];
    await sends(page, methods, asked);
    // While it cannot be noted, the page does not open.
    await fail(page, 'account.notePageDeletion', 'Not now');
    await controls.toPage.click();
    await page.getByText(/Dirac could not open the page: Not now/).waitFor();
    // A page that opened all the same takes a moment to be known.
    await page.waitForTimeout(500);
    assert.equal(context.pages().length, 1, 'the page opened');
    await fail(page, 'account.notePageDeletion');
    const opened = context.waitForEvent('page');
    await controls.toPage.click();
    assert.equal((await opened).url(), 'https://accounts.example.org/delete');
    const noted = ['account.notePageDeletion', { signIn: 'sign-in-1', opening: true }];
    await sends(page, methods, [...asked, noted, noted]);
    await done();
  }

  console.log(JSON.stringify({ passed: true }));
} finally {
  await browser.close();
}
