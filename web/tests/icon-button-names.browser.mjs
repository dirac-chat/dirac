// Every button, link, switch, checkbox, field and drop-down on the screen has
// a name a screen reader can say, also one that shows only an icon or a
// picture, and one whose words stand beside it: a tooltip that is there only
// while the pointer rests on the button is no name, and neither is the value a
// drop-down shows. Opens the harness pages of other suites and the settings,
// with what they can show open, and lists what has none.
//
// Around a room, a call and signing in (`app` below) a control also differs
// in its name from the one beside it, says whether it is open, chosen, on or
// busy, is there for the keyboard, shows the focus, and gives it back when
// what it opened is closed. What a person must hear of is said once.
//
// Needs no homeserver.
/* eslint-disable no-await-in-loop, no-restricted-syntax */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Icons } from 'folds';
import {
  installControls,
  listen,
  mouseOnly,
  namedAsIcons,
  readyControls,
  sameNames,
  unsaidChoices,
  walk,
} from './support/controls.mjs';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.ICON_NAMES_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.ICON_NAMES_TEST_BROWSER ?? 'msedge');
const PATIENCE = { timeout: 15_000 };
const PHONE = { width: 390, height: 844 };
const COMPUTER = { width: 1280, height: 800 };

const button = (page, name) => page.getByRole('button', { name, exact: true });

/** Whether `right` comes true in time. */
const comesTrue = async (right) => {
  const end = Date.now() + 5000;
  while (!(await right())) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  return true;
};

/** Icons whose name is no plain word: "Send" may well be what a button does. */
const ICON_NAMES = Object.keys(Icons).filter((name) => /[a-z][A-Z]|\d/.test(name));

const ROLES = /** @type {const} */ ([
  'button',
  'link',
  'switch',
  'checkbox',
  'radio',
  'textbox',
  'searchbox',
  'spinbutton',
  'combobox',
  'slider',
]);

/** What is visible in one of the roles and has an empty name, as its HTML. */
const nameless = async (page) => {
  const found = await Promise.all(
    ROLES.map((role) =>
      page
        .getByRole(role, { name: /^\s*$/ })
        .filter({ visible: true })
        .evaluateAll((elements) => elements.map((element) => element.outerHTML.slice(0, 300)))
    )
  );
  return found.flat();
};

/** What the arrow of a drop-down is drawn with. */
const ARROW = Icons.ChevronBottom(false).props.d;
/** Buttons with the same arrow that say what they do: they open a part of the page. */
const OPENERS = ['Expand', 'Advanced Options'];

/** The visible drop-downs named only by the value they show, as their HTML. */
const namedByValue = (page) =>
  page
    .getByRole('button')
    .filter({ visible: true })
    .evaluateAll(
      (elements, { arrow, openers }) =>
        elements
          .filter(
            // The arrow follows the value; before the words, it unfolds a list.
            (element) =>
              [...element.querySelectorAll('path')].some(
                (path) =>
                  path.getAttribute('d') === arrow && path.closest('svg').previousSibling !== null
              ) &&
              !element.hasAttribute('aria-label') &&
              !element.hasAttribute('aria-labelledby') &&
              !openers.includes(element.textContent.trim())
          )
          .map((element) => element.outerHTML.slice(0, 300)),
      { arrow: ARROW, openers: OPENERS }
    );

/** The visible controls named or described by an ID that is not on the page, as their HTML. */
const lostNames = (page) =>
  page
    .locator('[aria-labelledby], [aria-describedby]')
    .filter({ visible: true })
    .evaluateAll((elements) =>
      elements
        .filter((element) =>
          ['aria-labelledby', 'aria-describedby']
            .flatMap((name) => element.getAttribute(name)?.split(/\s+/).filter(Boolean) ?? [])
            .some((id) => !document.getElementById(id))
        )
        .map((element) => element.outerHTML.slice(0, 300))
    );

const surfaces = [
  { press: ['search'], names: ['Test room'] },
  { press: ['join'], names: ['Close'], controls: { textbox: ['Address'] } },
  { press: ['topic'], names: ['Close'] },
  { press: ['uia'], names: ['Show password', 'Exit authentication'] },
  { press: ['share'], names: ['Test room'] },
  { press: ['create-room'], names: ['Close'], controls: { textbox: ['Name'] } },
  { press: ['create-space'], names: ['Close'], controls: { textbox: ['Name'] } },
  { press: ['Add Server'], names: ['Close'] },
  { press: ['pwa'], names: ['Close'] },
  { press: ['menu', 'View Source'], names: ['Close'] },
  { press: ['menu', 'Report'], names: ['Close'], controls: { textbox: ['Reason'] } },
];

const TOOLBAR = [
  'Bold',
  'Italic',
  'Underline',
  'Strike Through',
  'Inline Code',
  'Spoiler',
  'Block Quote',
  'Block Code',
  'Ordered List',
  'Unordered List',
  'Markdown',
];

/** The settings and a room's settings: one page of them each. */
const settings = [
  {
    query: 'settings=GeneralPage',
    names: ['Theme Light', 'Time Zone System'],
    controls: { switch: ['System Theme'], spinbutton: ['Page Zoom'] },
  },
  { query: 'settings=MessagesPage', names: ['Message Layout Modern'] },
  { query: 'settings=MediaUploadsPage' },
  { query: 'settings=SearchPage' },
  { query: 'settings=EmojisStickersPage' },
  {
    query: 'settings=AccountPage',
    controls: {
      switch: ['Optimize profile pictures'],
      textbox: ['Display Name', 'Select User'],
    },
  },
  {
    query: 'settings=NotificationPage',
    names: ['Rooms Show Unread', 'Mention @room Notify Silent'],
    controls: {
      switch: ['Notification Sound', 'Sync Across Devices'],
      textbox: ['Select Keyword', 'Block Mentions'],
    },
  },
  { query: 'settings=DeveloperToolsPage' },
  { query: 'room=GeneralPage' },
  { query: 'room=PermissionsPage' },
  { query: 'room=EmojisStickersPage', controls: { textbox: ['Name'] } },
  { query: 'room=SearchIndexPage' },
  { query: 'room=DeveloperToolsPage' },
  { query: 'dialog=poll' },
  { query: 'dialog=jump' },
];

/**
 * A harness page, what brings up what it can show (its own API, then buttons
 * to press), and names that must be there then, so that a page that shows
 * nothing does not pass: `names` of buttons, `controls` of the other roles.
 */
const SCENES = [
  ...surfaces.map((scene) => ({ url: 'mobile-surfaces.html', phone: true, ...scene })),
  ...surfaces.map((scene) => ({ url: 'mobile-surfaces.html?mobile=false', ...scene })),
  {
    url: 'mobile-surfaces.html?mobile=false',
    press: ['create-room', 'Advanced Options'],
    names: ['Close'],
  },
  {
    url: 'mobile-surfaces.html?stack=emoji',
    phone: true,
    press: ['Open child'],
    names: ['Recent', 'Smileys & People', 'Flags'],
  },
  {
    url: 'call-share.html',
    mount: () => window.callShareHarness.mount(true),
    names: [
      'Turn Off Microphone',
      'Turn Off Sound',
      'Start Camera',
      'Start Screenshare',
      'Open Chat',
      'Call options',
      'End',
    ],
  },
  // The name of a toggle says what a press does now.
  {
    url: 'call-share.html',
    mount: () => window.callShareHarness.mount(true),
    press: ['Turn Off Sound', 'Open Chat'],
    names: ['Turn On Sound', 'Close Chat'],
  },
  { url: 'copy-chat-log.html', names: ['Ada', 'Bob'] },
  { url: 'copy-chat-log.html?compact', names: ['Ada', 'Bob'] },
  {
    url: 'message-edit.html',
    names: ['Formatting', 'Emoji'],
    controls: { textbox: ['Edit message...'] },
  },
  { url: 'message-edit.html?touch', phone: true, names: ['Formatting', 'Emoji'] },
  { url: 'message-edit.html', press: ['Formatting'], names: [...TOOLBAR, 'Heading'] },
  {
    url: 'message-edit.html',
    press: ['Formatting', 'Heading'],
    names: ['Heading 1', 'Heading 2', 'Heading 3'],
  },
  // The heading button says which heading the text is.
  {
    url: 'message-edit.html',
    press: ['Formatting', 'Heading', 'Heading 2'],
    names: [...TOOLBAR, 'Heading 2'],
  },
  {
    url: 'message-edit.html',
    press: ['Formatting', 'Bold'],
    names: [...TOOLBAR, 'Heading', 'Exit Formatting'],
  },
  {
    url: 'message-edit.html?touch',
    phone: true,
    press: ['Formatting'],
    names: [...TOOLBAR, 'Heading'],
  },
  {
    url: 'pack-media.html',
    mount: () => window.packTests.mountPack(true, true),
    names: ['Delete', 'Edit'],
  },
  {
    url: 'pack-management.html',
    mount: () => window.packManagement.mount('room'),
    names: ['Close'],
  },
  {
    url: 'pack-management.html',
    mount: () => window.packManagement.mount('favorites'),
    names: ['View'],
  },
  { url: 'crypto-dialogs.html?view=message-keys', names: ['Close'] },
  { url: 'crypto-dialogs.html?view=set-up-recovery&phone', phone: true, names: ['Close'] },
  { url: 'crypto-dialogs.html?view=devices', names: ['Close'] },
  { url: 'crypto-dialogs.html?view=devices&phone', phone: true, names: ['Back'] },
  { url: 'search-settings.html', names: ['Close'] },
  { url: 'search-settings.html?mobile', phone: true, names: ['Back'] },
  { url: 'recent-mentions.html', press: ['Open mentions'], names: ['Close'] },
  { url: 'login-switch.html', names: ['Username help', 'Show password'] },
  { url: 'sign-out.html?view=ended', names: ['Log in again'] },
  ...settings.map(({ query, ...scene }) => ({ url: `settings-pages.html?${query}`, ...scene })),
  ...settings.map(({ query, ...scene }) => ({
    url: `settings-pages.html?${query}&mobile`,
    phone: true,
    ...scene,
  })),
];

const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';
const HARBOR_PAGE = `main-view.html#/home/${HARBOR}`;
const VOICE_PAGE = 'client-pages.html#/home/!voice:example.org';
const PICTURE = fileURLToPath(
  new URL('../public/res/android/android-chrome-192x192.png', import.meta.url)
);

/** Has the harbor room get these events and waits for `text` to show. */
const arrives = async (page, text, ...events) => {
  await page.getByText('See you at the pier').last().waitFor(PATIENCE);
  await page.evaluate(
    ({ room, all }) =>
      window.world.push(room, .../** @type {Parameters<typeof window.world.push>[1][]} */ (all)),
    { room: HARBOR, all: events.map((event, index) => ({ id: `$new${index}`, ...event })) }
  );
  if (text) await page.getByText(text).last().waitFor(PATIENCE);
};
const message = (content, more = {}) => ({
  sender: ADA,
  body: { t: 'message', eventType: 'm.room.message', content },
  ...more,
});
const attached = (msgtype, body, mimetype) =>
  message({
    msgtype,
    body,
    url: `mxc://example.org/${body}`,
    info: { w: 192, h: 192, mimetype, size: 9000, duration: 4000 },
  });
const poll = {
  question: 'Which day?',
  kind: 'disclosed',
  maxSelections: 1,
  answers: [
    { id: 'a', text: 'Monday' },
    { id: 'b', text: 'Tuesday' },
  ],
  votes: [
    { id: 'a', count: 1, voters: [ADA] },
    { id: 'b', count: 0, voters: [] },
  ],
  voterCount: 1,
  ownAnswers: ['a'],
  unreadable: 0,
  incomplete: false,
  editable: false,
};
const own = (text, sendState) => ({
  sender: '@robin:example.org',
  eventId: undefined,
  isOwn: true,
  text,
  sendState,
});
/** Opens the menu of a message. */
const menuOf = async (page, text) => {
  await page
    .getByText(text)
    .last()
    .click({ button: 'right', ...PATIENCE });
  await button(page, 'Copy Text').waitFor(PATIENCE);
};
const write = async (page, text) => {
  await page.getByRole('textbox', { name: 'Send a message...' }).click(PATIENCE);
  await page.keyboard.type(text);
};

/**
 * The app itself around a room and a call. `run` brings up what is looked at;
 * `states` are what a control must say of itself then: its role, its name, an
 * attribute and the value of it.
 */
const app = [
  {
    url: HARBOR_PAGE,
    names: ['Profile of Ada Quill', 'Ada Quill', 'Start Call', 'Members'],
    controls: {
      link: ['Ada Quill', 'Harbor Plans', 'Garden Club 2 unread messages'],
    },
    states: [
      ['link', 'Harbor Plans', 'aria-current', 'page'],
      ['link', 'Attic', 'aria-current', null],
      ['button', /^Robin Vale: Home/, 'aria-current', 'true'],
      ['button', 'Rooms', 'aria-expanded', 'true'],
      ['button', 'Add', 'aria-expanded', 'false'],
      ['button', 'Joined', 'aria-expanded', 'false'],
      ['button', 'A to Z', 'aria-expanded', 'false'],
      ['button', 'Formatting', 'aria-expanded', 'false'],
      ['button', 'Members', 'aria-pressed', 'true'],
    ],
  },
  // A count says what it counts, in its row and on the rail; a mark without a
  // number says that something is unread.
  {
    url: HARBOR_PAGE,
    run: (page) =>
      page.evaluate(() => {
        const { world } = window;
        world.unread('!attic:example.org', { messages: 1 });
        world.unread('!dov:example.org', { messages: 2, mentions: 2 });
        world.unread('!trail:example.org', { messages: 3, notifications: 0 });
        world.unread('!kilns:example.org', { messages: 5, notifications: 0 });
        world.addRoom({ roomId: '!fern:example.org', name: 'Fern', membership: 'invited' });
      }),
    names: ['Robin Vale: Home, 9 unread messages, 3 mentions, 1 invite', 'Makers Guild, unread'],
    controls: {
      link: [
        'Attic 1 unread message',
        'Garden Club 2 unread messages',
        'Ledger 4 unread messages, 1 mention',
        'Dov Ashby 2 mentions',
        'Trail Notes unread',
        'Invites 1 invite',
      ],
    },
  },
  // The lists beside the room: how many are pinned, and whose message a button is for.
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await page.getByText('See you at the pier').last().waitFor(PATIENCE);
      await page.evaluate(
        (room) => window.world.change(room, {}, { pinnedEventIds: ['$survey', '$tides'] }),
        HARBOR
      );
      await button(page, 'Pinned messages, 2').click(PATIENCE);
    },
    names: ['Unpin the message of Ada Quill', 'Go to the message of Ada Quill', 'Close'],
    states: [
      ['button', 'Pinned messages, 2', 'aria-pressed', 'true'],
      ['button', 'Members', 'aria-pressed', 'false'],
    ],
  },
  {
    url: HARBOR_PAGE,
    press: ['Recent mentions'],
    controls: { switch: ['Also messages with my name'] },
    states: [['button', 'Recent mentions', 'aria-pressed', 'true']],
  },
  // Under the focus the count gives way to the row's buttons, but not its words.
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await page.getByRole('link', { name: /^Garden Club/ }).focus(PATIENCE);
      await button(page, 'Room options').waitFor(PATIENCE);
    },
    controls: { link: ['Garden Club 2 unread messages'] },
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await page.getByText('See you at the pier').last().waitFor(PATIENCE);
      await page.keyboard.press('Control+k');
    },
    names: ['Garden Club 2 unread messages', 'Ledger 4 unread messages, 1 mention'],
  },
  // Settings only lie over the page, and the found members are no choice.
  {
    url: HARBOR_PAGE,
    press: ['Settings'],
    states: [
      ['button', 'Settings', 'aria-current', null],
      ['button', /^Robin Vale: Home/, 'aria-current', 'true'],
    ],
  },
  {
    url: HARBOR_PAGE,
    press: ['Find a member'],
    run: (page) => page.keyboard.type('dov'),
    names: ['1 Result'],
    states: [['button', '1 Result', 'aria-pressed', null]],
  },
  { url: HARBOR_PAGE, phone: true, names: ['Back', 'More options', 'Formatting', 'Emoji'] },
  {
    url: 'main-view.html#/home/',
    press: ['Rooms'],
    states: [
      ['button', 'Rooms', 'aria-expanded', 'false'],
      ['button', 'People', 'aria-expanded', 'true'],
    ],
  },
  {
    url: 'main-view.html#/!guild:example.org/!looms:example.org',
    controls: { link: ['Lobby', 'Message Search'] },
    states: [
      ['link', /Loom/, 'aria-current', 'page'],
      ['button', 'Makers Guild', 'aria-current', 'true'],
    ],
  },
  {
    url: HARBOR_PAGE,
    press: ['More options', 'Notifications'],
    states: [
      ['button', 'Default', 'aria-current', 'true'],
      ['button', 'Notify Loud', 'aria-current', 'false'],
      ['switch', 'Mute Room', 'aria-checked', 'false'],
    ],
  },
  {
    url: HARBOR_PAGE,
    press: ['More options', 'Jump to Time', /^Time /],
    states: [['button', 'AM', 'aria-pressed', /true|false/]],
  },
  { url: HARBOR_PAGE, press: ['Formatting'], names: [...TOOLBAR, 'Heading'] },
  { url: HARBOR_PAGE, press: ['Add'], states: [['button', 'Add', 'aria-expanded', 'true']] },
  {
    url: HARBOR_PAGE,
    run: (page) => menuOf(page, 'High tide is at noon'),
    names: ['React with heart', 'Reply', 'Read Receipts', 'Copy Link'],
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await menuOf(page, 'See you at the pier');
      await button(page, 'Edit Message').last().click(PATIENCE);
    },
    names: ['Save', 'Cancel'],
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await menuOf(page, 'High tide is at noon');
      await button(page, 'Reply').last().click(PATIENCE);
    },
    names: ['Cancel reply'],
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await menuOf(page, 'High tide is at noon');
      await button(page, 'Reply in Thread').last().click(PATIENCE);
    },
    names: ['Send', 'Attach'],
  },
  { url: HARBOR_PAGE, run: (page) => write(page, '@A'), names: [/^Ada Quill @ada/] },
  { url: HARBOR_PAGE, run: (page) => write(page, ':smil'), names: [/:smile:/] },
  { url: HARBOR_PAGE, run: (page) => write(page, '/'), names: [/^\/invite/] },
  {
    url: HARBOR_PAGE,
    run: (page) => page.locator('[data-reaction-key]').first().click({ button: 'right' }),
    names: ['Close reactions'],
    states: [['tab', /^👍/u, 'aria-selected', 'true']],
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      const chosen = page.waitForEvent('filechooser', PATIENCE);
      await button(page, 'Attach').click(PATIENCE);
      await (await chosen).setFiles([PICTURE, fileURLToPath(import.meta.url)]);
    },
    names: ['Move up', 'Move down', 'Cancel Upload', 'Spoiler', 'Remove All'],
    states: [['button', 'Files', 'aria-expanded', 'true']],
  },
  {
    url: HARBOR_PAGE,
    run: (page) =>
      arrives(
        page,
        'Which day?',
        attached('m.image', 'pier.png', 'image/png'),
        attached('m.audio', 'bell.ogg', 'audio/ogg'),
        attached('m.file', 'plan.pdf', 'application/pdf'),
        attached('m.file', 'notes.txt', 'text/plain'),
        attached('m.video', 'tide.webm', 'video/webm'),
        { sender: ADA, body: { t: 'poll', eventType: 'm.poll.start', content: {}, poll } }
      ),
    names: ['pier.png', 'Play', 'Mute', 'Open PDF', 'Open File'],
    controls: { slider: ['Volume', 'Position'] },
    states: [
      ['radio', /Monday/, 'aria-checked', 'true'],
      ['radio', 'Tuesday', 'aria-checked', 'false'],
    ],
  },
  // A picture opens with the keyboard too.
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await arrives(page, '', attached('m.image', 'pier.png', 'image/png'));
      await button(page, 'pier.png').press('Enter', PATIENCE);
      await button(page, 'Show Metadata').press('Enter', PATIENCE);
    },
    names: ['Close image viewer', 'Zoom In', 'Zoom Out', 'Download', 'Hide Metadata'],
    states: [['tab', 'Metadata', 'aria-selected', 'true']],
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await arrives(page, '', attached('m.file', 'notes.txt', 'text/plain'));
      await button(page, 'Open File').press('Enter', PATIENCE);
    },
    names: ['Close', 'Copy All'],
  },
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await arrives(page, '', attached('m.file', 'plan.pdf', 'application/pdf'));
      await button(page, 'Open PDF').press('Enter', PATIENCE);
    },
    names: ['Close', 'Zoom In', 'Zoom Out'],
  },
  {
    url: HARBOR_PAGE,
    run: (page) =>
      arrives(
        page,
        'Failed to send',
        own('This did not go', { t: 'failed', reason: { t: 'other' }, error: 'No' }),
        { sender: ADA, body: { t: 'utd', cause: 'unknown' } }
      ),
    names: ['Retry', 'Delete'],
  },
  // A long description unfolds with the keyboard too.
  {
    url: HARBOR_PAGE,
    run: async (page) => {
      await arrives(page, 'Read more', {
        sender: ADA,
        text: 'https://news.example.net/lighthouse',
      });
      await button(page, 'Read more').press('Enter', PATIENCE);
      await button(page, 'Read more').waitFor({ state: 'detached', ...PATIENCE });
    },
  },
  {
    url: VOICE_PAGE,
    names: ['Join', 'Turn Off Microphone', 'Turn Off Sound', 'Start Camera', 'Open Chat'],
    controls: { link: [/^Voice Deck/] },
  },
  {
    url: VOICE_PAGE,
    press: ['Join'],
    states: [['button', 'Join', 'aria-busy', 'true']],
  },
  { url: VOICE_PAGE, press: ['Chat'], names: ['Close chat', 'Send'] },
  { url: 'client-pages.html?banner#/home/!lounge:example.org', names: ['Start Call'] },
  { url: 'login-switch.html?view=picker', names: ['Username help', 'Choose homeserver', 'Login'] },
  { url: 'qr-sign-in.html', names: ['Link'] },
  { url: 'crypto-dialogs.html?view=delete', names: ['Close'] },
  { url: 'crypto-dialogs.html?view=sign-in', names: ['Reset', 'Continue for now'] },
];
/** What opens by a press of Enter and closes by Escape, and says which it is. */
const OPENERS_BY_KEY = [
  'Home options',
  'Add',
  'Add a room',
  'Pinned messages',
  'Recent mentions',
  'More options',
  'Joined',
  'A to Z',
  'Stickers',
  'Emoji',
];

const failures = [];
const check = async (scene) => {
  const { url, phone = false, mount = undefined, press = [], names = [], controls = {} } = scene;
  const { run = undefined, states = [] } = scene;
  const context = await browser.newContext({ viewport: phone ? PHONE : COMPUTER });
  await readyControls(context);
  const page = await context.newPage();
  await page.route('**/_matrix/client/v1/media/**', (route) => route.fulfill({ path: PICTURE }));
  const label = [url, ...press].join(' > ');
  const expected = Object.entries({ button: names, ...controls }).flatMap(([role, named]) =>
    named.map((name) => ({ role, name }))
  );
  try {
    await page.goto(`${base}/tests/${url}`);
    if (mount) await page.evaluate(mount);
    for (const name of press) await button(page, name).last().click(PATIENCE);
    if (run) await run(page);
    // Waits until all names are there. Something without a name ends the wait:
    // it has failed already.
    const missing = async () => {
      const shown = await Promise.all(
        expected.map(({ role, name }) =>
          page.getByRole(/** @type {any} */ (role), { name, exact: true }).count()
        )
      );
      return expected.filter((_, index) => shown[index] === 0);
    };
    await page.getByRole('button').first().waitFor(PATIENCE);
    const until = Date.now() + PATIENCE.timeout;
    while (
      (await missing()).length > 0 &&
      (await nameless(page)).length === 0 &&
      Date.now() < until
    ) {
      await page.waitForTimeout(100);
    }
    failures.push(...(await nameless(page)).map((html) => `${label}: no name: ${html}`));
    failures.push(
      ...(await namedByValue(page)).map((html) => `${label}: named only by its value: ${html}`)
    );
    failures.push(
      ...(await lostNames(page)).map((html) => `${label}: named by what is not there: ${html}`)
    );
    failures.push(...(await missing()).map(({ role, name }) => `${label}: no ${role} "${name}"`));
    if (!app.includes(scene)) return;
    for (const [role, name, attribute, value] of states) {
      const control = page.getByRole(role, { name, exact: true, includeHidden: true }).first();
      const says = () => control.getAttribute(attribute, PATIENCE).catch(() => 'not there');
      const right = async () =>
        value instanceof RegExp ? value.test(await says()) : (await says()) === value;
      while (!(await right()) && Date.now() < until) await page.waitForTimeout(100);
      if (!(await right())) {
        failures.push(`${label}: ${role} "${name}" has ${attribute}=${await says()}, not ${value}`);
      }
    }
    const report = (what, found) =>
      failures.push(...found.map((one) => `${label}: ${what}: ${one}`));
    report('named as an icon', await namedAsIcons(page, ICON_NAMES));
    report('the same name beside it', await sameNames(page));
    report('chosen, but only drawn so', await unsaidChoices(page));
    report('only for a mouse', await mouseOnly(page));
  } catch (error) {
    failures.push(`${label}: ${error}`);
  } finally {
    await context.close();
  }
};

/** Opens a page for one of the checks below, and names it in what it finds. */
const using = async (url, look, viewport = COMPUTER) => {
  const context = await browser.newContext({ viewport });
  await readyControls(context);
  await listen(context);
  const page = await context.newPage();
  const expect = (right, what) => {
    if (!right) failures.push(`${url}: ${what}`);
  };
  try {
    await page.goto(`${base}/tests/${url}`);
    await look(page, expect);
  } catch (error) {
    failures.push(`${url}: ${error}`);
  } finally {
    await context.close();
  }
};
/** How often `text` was given to a screen reader to say, and that it was not forced on it. */
const saidOf = async (page, text) => {
  const said = await page.evaluate(() => window.said);
  const all = said.filter((one) => one.text.includes(text));
  assert.ok(
    all.every(({ live }) => live === 'polite'),
    `${text} interrupts`
  );
  return all.length;
};

/** Tab goes to everything and comes round, and the focus shows wherever it is. */
const byTab = (url, ready) =>
  using(url, async (page, expect) => {
    await page.getByText(ready).last().waitFor(PATIENCE);
    const { round, missed, unseen, stops } = await walk(page);
    expect(round, `Tab does not come round in ${stops} stops`);
    expect(stops > 20, `Tab gets to ${stops} controls only`);
    expect(missed.length === 0, `Tab does not get to: ${missed.join(', ')}`);
    expect(unseen.length === 0, `the focus does not show on: ${unseen.join(', ')}`);
  });

/** A menu says that it is open, and gives the focus back when it is closed by a key. */
const byKey = (name) =>
  using(HARBOR_PAGE, async (page, expect) => {
    await page.getByText('See you at the pier').last().waitFor(PATIENCE);
    // This very button: what it opens can have one of the same name.
    const opener = await button(page, name).last().elementHandle(PATIENCE);
    const open = () =>
      opener.evaluate(
        (one) => one.getAttribute('aria-expanded') ?? one.getAttribute('aria-pressed')
      );
    const settles = (wanted) => comesTrue(async () => (await open()) === wanted);
    expect((await open()) === 'false', `"${name}" does not say that it is closed`);
    await opener.press('Enter', PATIENCE);
    expect(await settles('true'), `"${name}" does not say that it is open`);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    expect(await settles('false'), `"${name}" is still open after Escape`);
    expect(
      await comesTrue(() => page.evaluate(() => document.activeElement !== document.body)),
      `the focus is nowhere after "${name}" is closed`
    );
  });
/** The buttons of a row that go with the focus: it goes back to the row. */
const rowKeepsFocus = () =>
  using(HARBOR_PAGE, async (page, expect) => {
    await page.getByRole('link', { name: 'Attic', exact: true }).focus(PATIENCE);
    await button(page, 'Room options').press('Enter', PATIENCE);
    await button(page, 'Copy Link').waitFor(PATIENCE);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    const back = () =>
      page.evaluate(() => !!document.activeElement.closest('[data-room-id="!attic:example.org"]'));
    expect(await comesTrue(back), 'the focus does not go back to the room of the menu');
  });

/** Finding a room by its button and leaving it with Escape goes back to the button. */
const findingGivesBack = () =>
  using(HARBOR_PAGE, async (page, expect) => {
    const opener = page.getByRole('button', { name: /^Find a room/ });
    await opener.press('Enter', PATIENCE);
    await page.keyboard.type('gard');
    await button(page, 'Garden Club 2 unread messages').waitFor(PATIENCE);
    await page.keyboard.press('Escape');
    const back = () => opener.evaluate((one) => one === document.activeElement);
    expect(await comesTrue(back), 'the focus does not go back to "Find a room"');
  });

/**
 * What goes wrong on the harbor's page, and what is then said of it: once,
 * and not again when the page is drawn again. `refused` is the command that
 * the backend refuses.
 */
const choose = (page, name) => button(page, name).last().click(PATIENCE);
const fromRoomMenu = async (page, name) => {
  await button(page, 'More options').first().click(PATIENCE);
  await choose(page, name);
};
const REFUSALS = [
  {
    refused: 'timeline.redact',
    says: 'Failed to delete message',
    run: async (page) => {
      await menuOf(page, 'See you at the pier');
      await choose(page, 'Delete');
      await page.getByText('This action is irreversible!').waitFor(PATIENCE);
      await choose(page, 'Delete');
    },
  },
  {
    refused: 'room.leave',
    says: 'Failed to leave room!',
    run: async (page) => {
      await fromRoomMenu(page, 'Leave Room');
      await choose(page, 'Leave');
    },
  },
  {
    refused: 'raw.request',
    says: 'Failed to report message!',
    run: async (page) => {
      await menuOf(page, 'High tide is at noon');
      await choose(page, 'Report');
      await page.getByRole('textbox', { name: 'Reason' }).fill('Spam', PATIENCE);
      await choose(page, 'Report');
    },
  },
  {
    refused: 'timeline.send',
    says: 'The poll was refused',
    run: async (page) => {
      await choose(page, 'Poll');
      // Typed: what Playwright fills in at once stays empty here in Firefox.
      await page
        .getByRole('textbox', { name: 'Question' })
        .pressSequentially('Which day?', PATIENCE);
      await page.getByPlaceholder('Option 1').pressSequentially('Monday');
      await page.getByPlaceholder('Option 2').pressSequentially('Tuesday');
      await choose(page, 'Create poll');
    },
  },
  {
    refused: 'room.eventAt',
    says: 'No message is there',
    run: async (page) => {
      await fromRoomMenu(page, 'Jump to Time');
      await choose(page, 'Open Timeline');
    },
  },
  {
    refused: 'timeline.edit',
    says: 'Failed to save edit',
    run: async (page) => {
      await menuOf(page, 'See you at the pier');
      await choose(page, 'Edit Message');
      await button(page, 'Save').waitFor(PATIENCE);
      await page.keyboard.press('End');
      await page.keyboard.type(' again');
      await choose(page, 'Save');
    },
  },
  {
    refused: 'timeline.react',
    says: 'Failed to react to the message',
    run: async (page) => {
      await menuOf(page, 'High tide is at noon');
      await choose(page, 'React with heart');
    },
  },
  {
    refused: 'room.setPinned',
    says: 'The message was not unpinned',
    run: async (page) => {
      await page.evaluate(
        (room) => window.world.change(room, {}, { pinnedEventIds: ['$tides'] }),
        HARBOR
      );
      await choose(page, 'Pinned messages, 1');
      await page
        .getByRole('button', { name: /^Unpin/ })
        .last()
        .click(PATIENCE);
    },
  },
  {
    refused: 'room.mentions',
    says: 'Older mentions could not be loaded.',
    run: (page) => choose(page, 'Recent mentions'),
  },
  // One that fails at once, and one whose card was there before.
  {
    refused: 'timeline.send',
    says: 'Failed — The send was refused',
    run: async (page) => {
      await write(page, 'It stays here');
      await page.keyboard.press('Enter');
    },
  },
  {
    refused: 'timeline.send',
    says: 'Failed — Refused after a while',
    never: 'Sending…',
    run: async (page) => {
      await page.evaluate(() => window.world.hold('timeline.send'));
      await write(page, 'It takes a while');
      await page.keyboard.press('Enter');
      await page.locator('[data-outbox-entry]').getByText('Sending…').waitFor(PATIENCE);
      await page.evaluate(() => window.world.release('timeline.send'));
    },
  },
];
const refusalSaid = ({ refused, says, never = undefined, run }) =>
  using(HARBOR_PAGE, async (page, expect) => {
    await page.getByText('See you at the pier').last().waitFor(PATIENCE);
    await page.evaluate(
      ([method, why]) => window.world.refuse(/** @type {any} */ (method), why),
      [refused, says.replace('Failed — ', '')]
    );
    await run(page);
    await page.getByText(says).waitFor(PATIENCE);
    expect(await comesTrue(async () => (await saidOf(page, says)) > 0), `"${says}" is not said`);
    await page.evaluate((room) => window.world.type(room, ['@ada:example.org']), HARBOR);
    await page.waitForTimeout(300);
    const times = await saidOf(page, says);
    expect(times < 2, `"${says}" is said ${times} times`);
    if (never) expect((await saidOf(page, never)) === 0, `"${never}" is said`);
  });

/** A second notice, and the first is not said again with it. */
const noticesSaid = () =>
  using(HARBOR_PAGE, async (page, expect) => {
    await page.getByText('High tide is at noon').last().waitFor(PATIENCE);
    await page.evaluate(() => {
      window.world.refuse('timeline.react');
      window.world.refuse('room.setPinned');
    });
    await menuOf(page, 'High tide is at noon');
    await choose(page, 'React with heart');
    await page.getByText('Your reaction was not sent').waitFor(PATIENCE);
    await menuOf(page, 'High tide is at noon');
    await choose(page, 'Pin Message');
    expect(
      await comesTrue(async () => (await saidOf(page, 'The message was not pinned')) === 1),
      'the second notice is not said'
    );
    const times = await saidOf(page, 'Your reaction was not sent');
    expect(times === 1, `the first notice is said ${times} times`);
  });

/** How a download ends is said, and not that it is on its way. */
const downloadSaid = (wait) =>
  using(HARBOR_PAGE, async (page, expect) => {
    await page.route('**/_matrix/client/v1/media/**', async (route) => {
      await new Promise((resolve) => {
        setTimeout(resolve, wait);
      });
      await route.fulfill({ status: 404, body: '{}' });
    });
    await arrives(page, '', attached('m.file', 'plan.zip', 'application/zip'));
    await page.getByRole('button', { name: /^Download/ }).click(PATIENCE);
    if (wait > 1000) await page.getByText('Downloading plan').waitFor(PATIENCE);
    await page.getByText('Failed to download').waitFor(PATIENCE);
    const what = `a download that fails after ${wait} ms`;
    expect(
      await comesTrue(async () => (await saidOf(page, 'Failed to download')) > 0),
      `${what} is not said`
    );
    await page.waitForTimeout(300);
    const times = await saidOf(page, 'Failed to download');
    expect(times < 2, `${what} is said ${times} times`);
    expect((await saidOf(page, 'Downloading')) === 0, `${what} is said on its way`);
  });

/**
 * A call that cannot connect, on a computer by the bar below the page and on a
 * phone by the call's own screen: each attempt and the end once.
 */
const callErrorSaid = (viewport) =>
  using(
    VOICE_PAGE,
    async (page, expect) => {
      await page.route('**/public/element-call/index.html**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<script>
            const widgetId = new URLSearchParams(location.search).get('widgetId');
            const say = (action, data) => parent.postMessage(
              { api: 'fromWidget', widgetId, requestId: action, action, data }, location.origin);
            say('content_loaded', {});
            say('set_always_on_screen', { value: false });
          </script>`,
        })
      );
      await button(page, 'Join').click(PATIENCE);
      const end = 'Call failed after 3 attempts';
      await page.getByText(end).first().waitFor(PATIENCE);
      const where = `on a screen ${viewport.width} wide`;
      expect(await comesTrue(async () => (await saidOf(page, end)) > 0), `no end said ${where}`);
      await page.waitForTimeout(300);
      const said = (await page.evaluate(() => window.said)).map(({ text }) => text);
      expect(new Set(said).size === said.length, `said again ${where}: ${said.join(' | ')}`);
      expect((await saidOf(page, 'retrying (attempt 1 of 3)')) === 1, `no attempt said ${where}`);
    },
    viewport
  );

/** Said once, when it happens, and not again when the page draws it again. */
const failureSaid = () =>
  using(HARBOR_PAGE, async (page, expect) => {
    const since = Date.now();
    await arrives(page, 'This did not go', own('This did not go', { t: 'pending', since }));
    const change = (fields) =>
      page.evaluate(
        ({ room, given }) => window.world.patch(room, '$new0', /** @type {any} */ (given)),
        { room: HARBOR, given: fields }
      );
    const failed = { t: 'failed', reason: { t: 'other' }, error: 'No' };
    await change({ sendState: failed });
    expect(await comesTrue(async () => (await saidOf(page, 'Failed to send')) === 1), 'not said');
    await change({ sendState: { ...failed } });
    await change({ ts: since + 1000 });
    await page.getByRole('link', { name: 'Attic', exact: true }).click(PATIENCE);
    await page.getByText('See you at the pier').waitFor({ state: 'detached', ...PATIENCE });
    await page.getByRole('link', { name: 'Harbor Plans', exact: true }).click(PATIENCE);
    await page.getByText('Failed to send').waitFor(PATIENCE);
    await page.waitForTimeout(300);
    const times = await saidOf(page, 'Failed to send');
    expect(times === 1, `the failure is said ${times} times`);
  });
const connectionSaid = () =>
  using('top-banner.html?screen=wide', async (page, expect) => {
    await page.getByTestId('room-header').waitFor(PATIENCE);
    const lose = () => page.evaluate(() => window.topBanner.session({ sync: 'offline' }));
    await lose();
    await page.getByText('Connection Lost!').waitFor(PATIENCE);
    await lose();
    await page.waitForTimeout(300);
    const times = await saidOf(page, 'Connection Lost!');
    expect(times === 1, `the lost connection is said ${times} times`);
  });
const resultsSaid = () =>
  using('main-view.html#/home/!trail:example.org', async (page, expect) => {
    await page.getByText('Trail note 260').waitFor(PATIENCE);
    await page.getByRole('textbox', { name: 'Search messages' }).click(PATIENCE);
    await page.keyboard.type('note 7');
    await page.keyboard.press('Enter');
    await page.getByText('11 results').waitFor(PATIENCE);
    expect(
      await comesTrue(async () => (await saidOf(page, '11 results')) === 1),
      'results not said'
    );
    await page.evaluate((room) => window.world.type(room, ['@ada:example.org']), HARBOR);
    await page.waitForTimeout(300);
    const times = await saidOf(page, 'results');
    expect(times === 1, `the results are said ${times} times`);
  });
const membersFoundSaid = () =>
  using(HARBOR_PAGE, async (page, expect) => {
    await button(page, 'Find a member').press('Enter', PATIENCE);
    await page.keyboard.type('dov');
    await page.getByText('1 Result').waitFor(PATIENCE);
    expect(await comesTrue(async () => (await saidOf(page, '1 Result')) === 1), 'members not said');
  });

try {
  // The checks themselves find an icon alone, one named only by a tooltip that
  // is not there, a control with its words only beside it, and a drop-down
  // with only its value.
  const page = await browser.newPage();
  const arrow = `<svg width="9" height="9"><path d="${ARROW}"></path></svg>`;
  await page.setContent(
    `<button><svg width="9" height="9"></svg></button>
     <button aria-labelledby="tooltip"><svg width="9" height="9"></svg></button>
     <a href="#x"><img alt="" width="9" height="9"></a>
     <button aria-label="Close"><svg width="9" height="9"></svg></button>
     <button style="display: none"></button>
     <p id="title">Sound</p>
     <button role="switch" aria-checked="true"></button>
     <button role="switch" aria-checked="true" aria-labelledby="title"></button>
     <input type="checkbox"><input><input type="number"><input type="range">
     <select><option></option></select>
     <button>Light ${arrow}</button>
     <button id="value" aria-labelledby="title value">Light ${arrow}</button>
     <button id="lost" aria-labelledby="gone lost">Light ${arrow}</button>
     <button>Expand ${arrow}</button>`
  );
  assert.equal((await nameless(page)).length, 9);
  assert.equal((await namedByValue(page)).length, 1);
  assert.equal((await lostNames(page)).length, 2);
  // And names that say nothing, one name twice, and a choice only drawn.
  await page.evaluate(installControls, 'button, a[href]');
  await page.setContent(
    `<button aria-label="VerticalDots"><svg width="9" height="9"></svg></button>
     <button aria-label="send-filled.svg"><svg width="9" height="9"></svg></button>
     <button aria-label="Send"><svg width="9" height="9"></svg></button>
     <div><button>Remove</button><button>Remove</button></div>
     <div role="group" aria-label="one.png"><button>Move up</button></div>
     <div role="group" aria-label="two.png"><button>Move up</button></div>
     <button aria-selected="true">Loud</button>
     <button role="tab" aria-selected="true">Mentions</button>
     <div aria-selected="true"><a href="#x" aria-current="page">Harbor</a></div>
     <div aria-selected="true"><a href="#y">Garden</a></div>`
  );
  assert.equal((await namedAsIcons(page, ICON_NAMES)).length, 2);
  assert.deepEqual(await sameNames(page), ['Remove']);
  assert.equal((await unsaidChoices(page)).length, 2);
  // And a focus that does not show, and a control that keeps it.
  await page.setContent(
    `<button>One</button>
     <button style="outline: none">Two</button>
     <button onkeydown="event.preventDefault()">Three</button>
     <button>Four</button>`
  );
  assert.deepEqual(await walk(page), { round: true, missed: ['Four'], unseen: ['Two'], stops: 3 });
  await page.close();

  const all = [...SCENES, ...app];
  const waiting = [
    ...all.map((scene) => () => check(scene)),
    () => byTab(HARBOR_PAGE, 'See you at the pier'),
    () => byTab(VOICE_PAGE, 'Join'),
    ...OPENERS_BY_KEY.map((name) => () => byKey(name)),
    rowKeepsFocus,
    findingGivesBack,
    ...REFUSALS.map((refusal) => () => refusalSaid(refusal)),
    noticesSaid,
    () => downloadSaid(0),
    () => downloadSaid(1500),
    () => callErrorSaid(COMPUTER),
    () => callErrorSaid(PHONE),
    failureSaid,
    connectionSaid,
    resultsSaid,
    membersFoundSaid,
  ];
  const lane = async () => {
    for (let job = waiting.shift(); job; job = waiting.shift()) await job();
  };
  await Promise.all([lane(), lane(), lane()]);
  assert.deepEqual(failures, []);
  console.log(`Every visible control has a name in ${all.length} scenes.`);
  console.log(`In ${app.length} of them it says its state, and a key does what a mouse does.`);
} finally {
  await browser.close();
}
