// What the menus of a room and of a space set directly: how the room
// notifies, blocked media, the pin among the rooms and the pin on the rail.
// What is kept on the device, and what goes to the account.

import assert from 'node:assert/strict';
import { API, GUILD, HARBOR, ME, ROOM, enc, withRoomOptions } from './support/roomOptions.mjs';

const NOTIFICATIONS = 'chat.dirac.room_notifications';
const HIDDEN = 'chat.dirac.hidden_media';
const PINNED_ROOMS = 'chat.dirac.pinned_rooms';
const PINNED_SPACES = 'chat.dirac.pinned_spaces';
const accountData = (type, content) => ['account data', null, type, content];
const PINS = `${API}/user/${enc(ME)}/account_data/${PINNED_SPACES}`;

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
    remoteAccount,
    stored,
  } = harness;

  // Where the controls are.
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const shows = (text) => page.getByText(text, { exact: true }).first().waitFor();
  // With what the room has of its own, in a word, after its name.
  const notifications = page.getByRole('button', { name: /^Notifications/ });
  const openRoomMenu = async () => {
    await page.getByText('Workshop', { exact: true }).first().click({ button: 'right' });
    await notifications.waitFor();
  };
  const openSpaceMenu = async (name) => {
    await button(name).click({ button: 'right' });
    await button('Space Settings').waitFor();
  };
  const closeMenus = async () => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await notifications.waitFor({ state: 'detached' });
  };
  /** The choices of the notification menu, the same for any message and for mentions. */
  const choiceOf = (group) => (choice) =>
    page
      .getByRole('group', { name: group, exact: true })
      .getByRole('menuitemradio', { name: new RegExp(`^${choice}`) });
  const notify = {
    open: () => notifications.click(),
    messages: choiceOf('Any message'),
    mentions: choiceOf('Mentions and keywords'),
    atRoom: () => page.getByRole('menuitemcheckbox', { name: 'Let @room notify you' }),
    mute: () => page.getByRole('menuitemcheckbox', { name: 'Mute this room' }),
  };

  const overrides = () => stored(`roomNotificationOverrides${ME}`);
  const hidden = () => stored(`hiddenMedia${ME}`);
  const opened = async (options) => {
    await mount({ show: 'room-menu', ...options });
    await shows('Workshop');
    await settled();
  };
  const rail = async (options) => {
    await mount({ show: 'rail', ...options });
    await button('Guild').waitFor();
    await settled();
  };

  await check('Each choice of the notification menu goes to the account at once', async () => {
    await opened();
    assert.deepEqual(await sent(), []);
    await openRoomMenu();
    await notify.open();
    const rooms = (override) => accountData(NOTIFICATIONS, { rooms: { [ROOM]: override } });

    await notify.messages('Silent').click();
    await expectSent([rooms({ regular: 'notify_silent' })]);
    await notify.messages('Sound').click();
    await expectSent([rooms({ regular: 'notify_loud' })]);
    await notify.messages('Unread').click();
    await expectSent([rooms({ regular: 'show_unread' })]);
    await notify.messages('Nothing').click();
    await expectSent([rooms({ regular: 'ignore' })]);
    assert.deepEqual(await overrides(), { [ROOM]: { regularMessages: 'ignore' } });

    await notify.mentions('Sound').click();
    await expectSent([rooms({ regular: 'ignore', special: 'notify_loud' })]);
    await notify.mentions('Silent').click();
    await expectSent([rooms({ regular: 'ignore', special: 'notify_silent' })]);
    await notify.mentions('Unread').click();
    await expectSent([rooms({ regular: 'ignore', special: 'show_ping' })]);
    await notify.mentions('Nothing').click();
    await expectSent([rooms({ regular: 'ignore', special: 'disable' })]);

    await notify.atRoom().click();
    await expectSent([rooms({ regular: 'ignore', special: 'disable', suppress_at_room: true })]);
    assert.deepEqual(await overrides(), {
      [ROOM]: { regularMessages: 'ignore', specialMessages: 'disable', suppressAtRoom: true },
    });

    await notify.atRoom().click();
    await expectSent([rooms({ regular: 'ignore', special: 'disable' })]);
    await notify.messages('Usual').click();
    await expectSent([rooms({ special: 'disable' })]);
    await notify.mentions('Usual').click();
    await expectSent([accountData(NOTIFICATIONS, { rooms: {} })]);
    assert.deepEqual(await overrides(), {});
  });

  await check('Mute is a push rule of its own and locks the other choices', async () => {
    await opened();
    await openRoomMenu();
    await notify.open();
    await notify.mute().click();
    await expectSent([['notifications.muteRoom', { roomId: ROOM, muted: true }]]);
    assert.deepEqual(await overrides(), { [ROOM]: { muted: true } });
    assert.ok(await notify.messages('Nothing').isDisabled());
    assert.ok(await notify.atRoom().isDisabled());
    await notify.mute().click();
    await expectSent([['notifications.muteRoom', { roomId: ROOM, muted: false }]]);
    assert.deepEqual(await overrides(), {});
  });

  await check('Other rooms and unknown fields of the account data are kept', async () => {
    await opened({
      accountData: {
        [NOTIFICATIONS]: { 'org.example.note': 1, rooms: { [HARBOR]: { regular: 'ignore' } } },
      },
    });
    await openRoomMenu();
    await notify.open();
    await notify.messages('Unread').click();
    await expectSent([
      accountData(NOTIFICATIONS, {
        'org.example.note': 1,
        rooms: { [HARBOR]: { regular: 'ignore' }, [ROOM]: { regular: 'show_unread' } },
      }),
    ]);
  });

  await check('A change that failed holds here and goes with the next one', async () => {
    await opened();
    await openRoomMenu();
    await notify.open();
    await fail(`account.setData ${NOTIFICATIONS}`);
    await notify.messages('Nothing').click();
    await settled();
    assert.deepEqual(await overrides(), { [ROOM]: { regularMessages: 'ignore' } });
    await heal();
    await forget();
    await notify.atRoom().click();
    await expectSent([
      accountData(NOTIFICATIONS, {
        rooms: { [ROOM]: { regular: 'ignore', suppress_at_room: true } },
      }),
    ]);
  });

  await check('What another device chose is taken over without an answer', async () => {
    await opened();
    await remoteAccount(NOTIFICATIONS, { rooms: { [ROOM]: { regular: 'show_unread' } } });
    await until(async () => (await overrides())?.[ROOM]?.regularMessages === 'show_unread');
    await settled();
    assert.deepEqual(await sent(), []);
  });

  await check('Without sync the choice stays on this device and says so', async () => {
    await opened({ settings: { syncRoomNotificationOverrides: false } });
    await openRoomMenu();
    await notify.open();
    assert.match(await notify.mute().getAttribute('aria-description'), /marks here\./);
    await notify.messages('Nothing').click();
    await notify.mute().click();
    await until(async () => (await overrides())?.[ROOM]?.muted === true);
    await settled();
    assert.deepEqual(await sent(), []);
    assert.deepEqual(await overrides(), { [ROOM]: { regularMessages: 'ignore', muted: true } });
  });

  await check('A stored level nobody knows counts as the default', async () => {
    await opened({
      settings: { syncRoomNotificationOverrides: false },
      stored: {
        [`roomNotificationOverrides${ME}`]: JSON.stringify({
          [ROOM]: { regularMessages: 'shout', specialMessages: 'disable' },
          [HARBOR]: 'broken',
        }),
      },
    });
    await openRoomMenu();
    await notify.open();
    await notify.atRoom().click();
    await until(async () => (await overrides())?.[ROOM]?.suppressAtRoom === true);
    assert.deepEqual(await overrides(), {
      [ROOM]: { specialMessages: 'disable', suppressAtRoom: true },
    });
  });

  await check('Blocked media is a list of rooms beside the one of people', async () => {
    await opened({
      accountData: { [HIDDEN]: { user_ids: ['@kim:example.org'], room_ids: [HARBOR] } },
    });
    await openRoomMenu();
    await button('Load media manually').click();
    await expectSent([
      accountData(HIDDEN, { user_ids: ['@kim:example.org'], room_ids: [HARBOR, ROOM] }),
    ]);
    assert.ok((await hidden()).includes(`room:${ROOM}`));
    await openRoomMenu();
    await button('Use usual media settings').click();
    await expectSent([accountData(HIDDEN, { user_ids: ['@kim:example.org'], room_ids: [HARBOR] })]);
    assert.ok(!(await hidden()).includes(`room:${ROOM}`));
  });

  await check('Blocked media stays here when its sync is off', async () => {
    await opened({ settings: { syncHiddenMediaLists: false } });
    await openRoomMenu();
    await button('Load media manually').click();
    await until(async () => (await hidden())?.includes(`room:${ROOM}`));
    await settled();
    assert.deepEqual(await sent(), []);
  });

  await check('A room is pinned, and unpinned again', async () => {
    await opened({
      accountData: { [PINNED_ROOMS]: { room_ids: [HARBOR], 'org.example.note': 1 } },
    });
    await openRoomMenu();
    await button('Pin Room').click();
    const moved = (to) => [['account.arrange', { list: 'pinnedRooms', item: ROOM, to: { t: to } }]];
    await expectSent(moved('on'));
    await button('Unpin Room').click();
    await expectSent(moved('out'));
    await button('Pin Room').waitFor();
  });

  await check('Search Index opens that page, for encrypted rooms only', async () => {
    await opened();
    await openRoomMenu();
    assert.equal(await button('Search Index').count(), 0);
    await closeMenus();
    await opened({ state: [['m.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' }]] });
    await openRoomMenu();
    await button('Search Index').click();
    const shown = page.getByTestId('address').filter({ hasText: 'settings=' });
    const address = new URLSearchParams((await shown.textContent()) ?? undefined);
    assert.equal(address.get('settings'), 'mine-media');
    assert.equal(address.get('settingsRoom'), ROOM);
    await settled();
    assert.deepEqual(await sent(), []);
  });

  await check('A pin on the rail is built on what the homeserver has now', async () => {
    await rail({ accountData: { [PINNED_SPACES]: { room_ids: [HARBOR], 'org.example.note': 1 } } });
    await forget();
    await openSpaceMenu('Guild');
    await button('Pin').click();
    await until(async () => (await sent()).length === 1);
    await settled();
    assert.deepEqual(await traffic(), [
      ['GET', PINS],
      accountData(PINNED_SPACES, { room_ids: [HARBOR, GUILD], 'org.example.note': 1 }),
    ]);
    assert.deepEqual(await stored(`railPinnedSpaces${ME}`), {
      pins: [HARBOR, GUILD],
      changes: {},
    });
    await forget();
    await openSpaceMenu('Harbor');
    await button('Unpin').click();
    await expectSent([accountData(PINNED_SPACES, { room_ids: [GUILD], 'org.example.note': 1 })]);
  });

  await check('A pin the homeserver did not take is kept here', async () => {
    await rail();
    await fail(`account.setData ${PINNED_SPACES}`);
    await openSpaceMenu('Guild');
    await button('Pin').click();
    await until(async () => (await sent()).length === 1);
    await settled();
    assert.deepEqual(await stored(`railPinnedSpaces${ME}`), {
      pins: [],
      changes: { [GUILD]: true },
    });
    await openSpaceMenu('Guild');
    await button('Unpin').waitFor();
  });

  console.log('Room and space menus: what is sent and kept passed.');
});
