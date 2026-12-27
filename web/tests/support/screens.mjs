// The screens the comparison takes, by name. Each starts from a fresh load of
// the app on the mock world (`mockWorld.ts`):
//
//   path      the address in the app
//   with      variations of the world (`worldVariations.ts`)
//   settings  settings that differ from the defaults
//   widths    the widths it is taken at; all of them when left out
//   sweep     also taken with every control hovered, then focused
//   open      the steps that lead to the screen itself
//   states    further pictures, each a step on from the one before it
//
// A step is given an `App` of `screenShots.mjs`, which finds a control by its
// accessible name and waits until the page is still after everything it does.

import { encodePng } from './png.mjs';

const HOME = '/home/';
const GENERAL = '/!field-notes:example.org/!general:example.org/';
const LOBBY = '/!field-notes:example.org/lobby';
/** A space whose rooms the user is not in. */
const OTHER_LOBBY = '/!garden:example.org/lobby';
const DESKTOP = [1440];
const PHONE = [390];

const OWN_MESSAGE = 'Yes, I will be there from seven.';
const OTHER_MESSAGE = 'The gate closes at six this evening.';

const COMPOSER = '[data-editable-name="RoomInput"]';

const close = (app) => app.key('Escape');
/** Closes what is open, then goes on with the next step. */
const then = (step) => async (app) => {
  await close(app);
  await step(app);
};
const press = (name, role) => (app) => app.press(name, role);
const pressText = (text) => (app) => app.press(app.text(text));
/** Gives the message box a file, on a phone through the sheet that asks what to attach. */
const attachFile = (name, type, content) => async (app) => {
  if (!app.wide) await app.press('Attach');
  await app.attach(app.wide ? 'Attach' : 'Files', { name, type, content });
};
const messageMenu = async (app, text) => {
  if (app.wide) {
    await app.hover(app.text(text));
    await app.press('Message options');
  } else {
    // A long press, which a mouse does with its other button.
    await app.pressRight(app.text(text));
  }
};
const fromMessageMenu = (text, item) => async (app) => {
  await messageMenu(app, text);
  await app.press(app.item(item));
};
const fromRoomMenu = (item) => async (app) => {
  await app.press('More options');
  await app.press(app.item(item));
};
const fromAddRoom = (item) => async (app) => {
  await app.press('Add a room');
  await app.press(app.item(item));
};
/** The list of members is open from the start where there is room for it. */
const openMembers = async (app) => {
  if (!app.desktop) await app.press('Members');
};
const openProfile = (userId) => async (app) => {
  await openMembers(app);
  await app.press(`css=button[data-user-id="${userId}"][aria-pressed]`);
};
/** Lets an app that tries again give up. */
const giveUp = (app) => app.pass(60000);
/** Only a desktop has these in the room's header; the others in its menu. The members are in both. */
const fromHeader = (name, item) => async (app) => {
  if (app.desktop) await app.press(name);
  else await fromRoomMenu(item)(app);
};

/** The pages of the settings given, one after the other. */
const settingsPages = (...names) =>
  Object.fromEntries(
    names.map((name, index) => [
      name.toLowerCase(),
      async (app) => {
        // A phone shows the list of pages, or one page.
        if (!app.wide && index > 0) await app.back();
        await app.press(name);
      },
    ])
  );
const PLACE_PAGES = [
  'Overview',
  'Access',
  'Members',
  'Permissions',
  'Emojis & Stickers',
  'Advanced',
];
const ROOM_SETTINGS = settingsPages('Notifications', 'Media & Search', ...PLACE_PAGES);
const SPACE_SETTINGS = settingsPages(...PLACE_PAGES);
const settingsPage = (name) => async (app) => {
  await app.press('Settings');
  await app.press(name);
};

export const SCREENS = [
  // The room list with the rail.
  {
    name: 'home',
    path: HOME,
    sweep: true,
    states: {
      'home menu': press('Home options'),
      'add a room': then(press('Add a room')),
      'add a space': then(press('Add')),
      'room menu': then((app) => app.pressRight(/^Nest locations/, 'link')),
      'space menu': then((app) => app.pressRight(/^Field Notes/)),
      'rooms collapsed': then(press('Rooms')),
      'rail collapsed': press('Collapse Wren'),
    },
  },
  { name: 'home-no-rooms', path: HOME, with: ['noRooms'] },
  { name: 'home-loading', path: HOME, with: ['roomsLoading'] },
  { name: 'home-offline', path: GENERAL, with: ['offline'], open: (app) => app.pass(6000) },
  { name: 'home-two-accounts', path: HOME, with: ['twoAccounts'] },
  { name: 'home-unverified', path: HOME, with: ['unverified'] },
  { name: 'home-call', path: '/!field-notes:example.org/', with: ['callUnderWay'] },
  {
    name: 'space',
    path: '/!field-notes:example.org/',
    states: { 'space menu': press('Space options') },
  },
  {
    name: 'find-a-room',
    path: HOME,
    open: pressText('Find a room'),
    states: {
      found: (app) => app.type('nest'),
      'nothing found': (app) => app.type('zzz'),
    },
  },
  { name: 'starting', path: HOME, with: ['starting'] },
  { name: 'open-elsewhere', path: HOME, with: ['openElsewhere'] },
  { name: 'session-ended', path: HOME, with: ['sessionEnded'] },

  // A room.
  {
    name: 'room',
    path: GENERAL,
    sweep: true,
    states: {
      'message hovered': (app) => app.hover(app.text(OWN_MESSAGE)),
      'room menu': press('More options'),
      'older messages': then((app) => app.scroll('[data-message-id]', -900)),
      'oldest messages': (app) => app.scroll('[data-message-id]', -100000),
    },
  },
  { name: 'room-compact', path: GENERAL, settings: { messageLayout: 1 }, widths: [390, 1440] },
  { name: 'room-loading', path: GENERAL, with: ['timelineLoading'] },
  { name: 'room-fails', path: GENERAL, with: ['timelineFails'] },
  { name: 'room-empty', path: '/home/!empty:example.org/' },
  { name: 'room-typing', path: '/home/!heron:example.org/', with: ['typing'] },
  { name: 'room-replaced', path: '/home/!replaced:example.org/' },
  { name: 'room-encrypted', path: '/home/!encrypted:example.org/' },
  { name: 'room-voice', path: '/!field-notes:example.org/!voice:example.org/' },
  {
    name: 'room-voice-call',
    path: '/!field-notes:example.org/!voice:example.org/',
    with: ['callUnderWay'],
  },
  { name: 'room-not-joined', path: '/home/!ponds:example.net/?viaServers=example.net' },
  {
    name: 'room-voice-chat',
    path: '/!field-notes:example.org/!voice:example.org/',
    widths: DESKTOP,
    open: press('Chat'),
  },
  { name: 'room-topic', path: GENERAL, open: press(/^Where the day starts/) },
  { name: 'room-notifications', path: GENERAL, open: fromRoomMenu('Notifications') },
  { name: 'room-invite', path: GENERAL, open: fromRoomMenu('Invite') },
  { name: 'room-jump-to-time', path: GENERAL, open: fromRoomMenu('Jump to Time') },
  { name: 'room-leave', path: GENERAL, open: fromRoomMenu('Leave Room') },
  { name: 'room-pinned', path: GENERAL, open: fromHeader(/^Pinned messages/, /^Pinned Messages/) },
  { name: 'room-mentions', path: GENERAL, open: fromHeader('Recent mentions', 'Recent Mentions') },
  {
    name: 'room-search',
    path: GENERAL,
    open: async (app) => {
      if (app.desktop) await app.press('Search messages', 'textbox');
      else await app.press('Search in this room');
      await app.type('hello');
      await app.key('Enter');
    },
  },
  { name: 'room-readers', path: GENERAL, open: press('Show users following the conversation') },

  // Threads.
  { name: 'thread', path: `${GENERAL}?thread=$thread-root`, sweep: true },
  {
    name: 'threads-loading',
    path: `${GENERAL}?thread=$thread-root`,
    with: ['threadsLoading'],
    widths: DESKTOP,
  },

  // Members and profiles.
  {
    name: 'members',
    path: GENERAL,
    open: openMembers,
    states: {
      'sort menu': press('Sort: A to Z'),
      'filter menu': then(press('Filter: Joined')),
      searched: async (app) => {
        if (app.desktop) {
          await close(app);
          await app.press('Find a member');
        } else {
          // Escape would close the list itself here.
          await app.press(app.item('Joined'));
          await app.press('Type name...', 'textbox');
        }
        await app.type('fin');
      },
    },
  },
  {
    name: 'members-none',
    path: GENERAL,
    open: async (app) => {
      await openMembers(app);
      await app.press('Filter: Joined');
      await app.press(app.item('Banned'));
    },
    states: {
      'nobody found': async (app) => {
        if (app.desktop) await app.press('Find a member');
        else await app.press('Type name...', 'textbox');
        await app.type('zzz');
      },
    },
  },
  {
    name: 'members-loading',
    path: GENERAL,
    with: ['membersLoading'],
    open: openMembers,
  },
  { name: 'profile', path: GENERAL, sweep: true, open: openProfile('@finch:example.org') },
  { name: 'profile-own', path: GENERAL, open: openProfile('@wren:example.org') },

  // Messages.
  {
    name: 'message-menu',
    path: GENERAL,
    open: (app) => messageMenu(app, OWN_MESSAGE),
    states: { 'of another': then((app) => messageMenu(app, OTHER_MESSAGE)) },
    sweep: true,
  },
  { name: 'message-reaction', path: GENERAL, open: fromMessageMenu(OWN_MESSAGE, 'Add Reaction') },
  { name: 'message-reply', path: GENERAL, open: fromMessageMenu(OTHER_MESSAGE, 'Reply') },
  { name: 'message-edit', path: GENERAL, open: fromMessageMenu(OWN_MESSAGE, 'Edit Message') },
  { name: 'message-delete', path: GENERAL, open: fromMessageMenu(OWN_MESSAGE, 'Delete') },
  { name: 'message-report', path: GENERAL, open: fromMessageMenu(OTHER_MESSAGE, 'Report') },
  {
    name: 'message-receipts',
    path: GENERAL,
    open: fromMessageMenu(OWN_MESSAGE, 'Read Receipts'),
  },
  {
    name: 'message-reactions',
    path: GENERAL,
    sweep: true,
    open: fromMessageMenu('Add your name beside the mornings you can take.', 'View Reactions'),
  },
  {
    name: 'message-source',
    path: GENERAL,
    settings: { developerTools: true },
    open: fromMessageMenu(OWN_MESSAGE, 'View Source'),
  },
  {
    name: 'picture-viewer',
    path: GENERAL,
    sweep: true,
    open: press('[alt="marsh.png"]'),
    states: {
      'with metadata': press(/^show metadata$/i),
      'zoomed in': press('Zoom In'),
      'without gallery': press(/^hide gallery$/i),
    },
  },

  // The composer.
  {
    name: 'emoji-board',
    path: GENERAL,
    sweep: true,
    open: press('Emoji'),
    states: {
      searched: (app) => app.type('bird'),
      'nothing found': (app) => app.type('zzz'),
    },
  },
  {
    name: 'stickers',
    path: GENERAL,
    open: async (app) => {
      if (app.desktop) await app.press('Stickers');
      else {
        await app.press('Emoji');
        await app.press('Sticker');
      }
    },
  },
  {
    name: 'formatting',
    path: GENERAL,
    sweep: true,
    open: press('Formatting'),
  },
  {
    name: 'composer',
    path: GENERAL,
    open: async (app) => {
      await app.press(COMPOSER);
      await app.type('A line that is written, and not sent yet');
    },
    states: {
      'people offered': (app) => app.type(' @fin'),
      'rooms offered': (app) => app.type(' #sig'),
      'emoji offered': (app) => app.type(' :avo'),
    },
  },
  {
    name: 'composer-commands',
    path: GENERAL,
    widths: [390, 1440],
    open: async (app) => {
      await app.press(COMPOSER);
      await app.type('/');
    },
  },
  {
    name: 'composer-upload',
    path: GENERAL,
    sweep: true,
    open: attachFile('notes.txt', 'text/plain', 'Bring the long lens.'),
    states: {
      'a picture after it': attachFile(
        'marsh.png',
        'image/png',
        encodePng(300, 200, (x) => [40, 90 + Math.floor(x / 3), 70])
      ),
      'covered as a spoiler': press('Spoiler'),
      'and a film without a still': attachFile('reeds.mp4', 'video/mp4', 'no film'),
      closed: press('[data-testid="upload-board"] [aria-expanded]'),
    },
  },
  { name: 'attach', path: GENERAL, widths: PHONE, open: press('Attach') },
  { name: 'poll', path: GENERAL, widths: DESKTOP, open: press('Poll') },

  // Space lobby.
  {
    name: 'lobby',
    path: LOBBY,
    sweep: true,
    states: {
      'space menu': (app) => app.press(app.wide ? 'Space options' : 'More options'),
      add: then(press(/^Add to /)),
      arrange: then(async (app) => {
        // The page is too narrow for the button of its own beside the room list.
        if (app.desktop) await app.press('Arrange');
        else {
          await app.press('More options');
          await app.press('Arrange rooms', 'menuitem');
        }
      }),
    },
  },
  { name: 'lobby-not-joined', path: OTHER_LOBBY },
  { name: 'lobby-loading', path: OTHER_LOBBY, with: ['lobbyLoading'] },
  { name: 'lobby-fails', path: OTHER_LOBBY, with: ['lobbyFails'], open: giveUp },
  {
    name: 'lobby-existing-room',
    path: LOBBY,
    open: async (app) => {
      await app.press(/^Add to /);
      await app.press('Existing room', 'menuitem');
    },
  },

  // Explore.
  { name: 'explore', path: '/explore/', widths: PHONE },
  { name: 'explore-featured', path: '/explore/featured/' },
  {
    name: 'explore-server',
    path: '/explore/example.net/',
    sweep: true,
  },
  { name: 'explore-loading', path: '/explore/example.net/', with: ['exploreLoading'] },
  { name: 'explore-fails', path: '/explore/example.net/', with: ['exploreFails'], open: giveUp },
  { name: 'explore-empty', path: '/explore/example.net/', with: ['exploreEmpty'] },
  { name: 'explore-add-server', path: '/explore/', open: press('Add server') },

  // Notifications, invites and search.
  { name: 'notifications', path: '/home/notifications/', sweep: true },
  { name: 'notifications-empty', path: '/home/notifications/', with: ['noNotifications'] },
  { name: 'notifications-loading', path: '/home/notifications/', with: ['notificationsLoading'] },
  {
    name: 'notifications-fail',
    path: '/home/notifications/',
    with: ['notificationsFail'],
    open: giveUp,
  },
  {
    name: 'invites',
    path: '/home/invites/',
    sweep: true,
  },
  { name: 'invites-empty', path: '/home/invites/', with: ['noInvites'] },
  { name: 'search', path: '/home/search/' },
  {
    name: 'search-results',
    path: '/home/search/?term=hello',
    sweep: true,
    states: { filters: press('Filters') },
  },
  { name: 'search-empty', path: '/home/search/?term=hello', with: ['searchEmpty'] },
  { name: 'search-loading', path: '/home/search/?term=hello', with: ['searchLoading'] },
  { name: 'search-fails', path: '/home/search/?term=hello', with: ['searchFails'], open: giveUp },

  // The forms for new rooms, spaces and chats.
  {
    name: 'new-room',
    path: '/home/create/',
    sweep: true,
    states: {
      public: press('Public', 'radio'),
      advanced: press('Advanced'),
    },
  },
  { name: 'new-room-dialog', path: HOME, open: fromAddRoom('Create Room') },
  { name: 'join-with-address', path: HOME, open: fromAddRoom('Join with an address') },
  { name: 'new-space', path: '/create/' },
  {
    name: 'new-space-dialog',
    path: HOME,
    open: async (app) => {
      await app.press('Add');
      await app.press(app.text('Create Space'));
    },
  },
  { name: 'new-chat', path: '/home/new-chat/' },
  { name: 'new-chat-dialog', path: HOME, open: press('New chat') },

  // Settings.
  {
    name: 'settings',
    path: HOME,
    open: press('Settings'),
    sweep: true,
    states: settingsPages(
      'Account',
      'Notifications',
      'Privacy',
      'Devices & Encryption',
      'Emojis & Stickers',
      'Appearance',
      'Messages',
      'Media',
      'Storage',
      'About'
    ),
  },
  {
    name: 'settings-time-zone-menu',
    path: HOME,
    widths: [390, 1440],
    open: async (app) => {
      await settingsPage('Appearance')(app);
      await app.press(/^Time zone: /);
    },
  },
  {
    name: 'devices-loading',
    path: HOME,
    with: ['devicesLoading'],
    open: settingsPage('Devices & Encryption'),
  },
  {
    name: 'devices-fail',
    path: HOME,
    with: ['devicesFail'],
    open: settingsPage('Devices & Encryption'),
  },
  {
    name: 'device-details',
    path: HOME,
    open: async (app) => {
      await settingsPage('Devices & Encryption')(app);
      await app.press(/^Name and details of /);
    },
  },
  {
    name: 'device-verify',
    path: HOME,
    open: async (app) => {
      await settingsPage('Devices & Encryption')(app);
      await app.press(/^Verify /);
    },
  },
  {
    name: 'log-out',
    path: HOME,
    open: async (app) => {
      await app.press('Settings');
      await app.press(/^Log out/);
    },
  },
  {
    name: 'room-settings',
    path: GENERAL,
    open: fromRoomMenu('Room Settings'),
    states: ROOM_SETTINGS,
  },
  {
    name: 'space-settings',
    path: '/!field-notes:example.org/',
    open: async (app) => {
      await app.press('Space options');
      await app.press('Space Settings');
    },
    states: SPACE_SETTINGS,
  },

  // Verification.
  { name: 'verification-asked', path: HOME, with: ['verificationAsked'] },
  { name: 'verification-compare', path: HOME, with: ['verificationCompare'] },

  // Signing in.
  {
    name: 'sign-in',
    path: '/login/',
    with: ['signedOut'],
    sweep: true,
    states: { homeservers: press('Choose homeserver') },
  },
  { name: 'register', path: '/register/', with: ['signedOut'] },
  { name: 'reset-password', path: '/reset-password/', with: ['signedOut'] },
  { name: 'add-account', path: HOME, open: press('Add Account', 'link') },
];
