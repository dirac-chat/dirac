import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually, openValues, storedItem, storedSettings } from './support/settingsValues.mjs';

const origin = process.env.SETTINGS_VALUES_TEST_URL ?? 'http://127.0.0.1:8095';

// --- Finding the controls: all that knows how the settings are laid out. ---

/** The smallest part of the page that holds both a title and a control of a role. */
const partOf = (page, title, role) =>
  page
    .locator('div')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByRole(role) })
    .last();

/** The switch of the setting called `title`. */
const switchOf = (page, title) => partOf(page, title, 'switch').getByRole('switch').first();

/** The button that shows the choice made for the setting called `title`. */
const choiceOf = (page, title) => partOf(page, title, 'button').getByRole('button').first();

/** Opens the list of the setting called `title`: the last thing on the page while open. */
const openList = async (page, title) => {
  const buttons = page.locator('button');
  const before = await buttons.count();
  await choiceOf(page, title).click();
  await buttons.nth(before).waitFor();
  const list = buttons.last().locator('xpath=..');
  const shown = await list.elementHandle();
  return { list, closed: () => shown.waitForElementState('hidden') };
};

/** Chooses `option` for the setting called `title`. */
const choose = async (page, title, option) => {
  const { list, closed } = await openList(page, title);
  await list.getByRole('button', { name: option, exact: true }).click();
  await closed();
};

/** The options offered for the setting called `title`, in order. */
const optionsOf = async (page, title) => {
  const { list, closed } = await openList(page, title);
  const names = await list.getByRole('button').allTextContents();
  await page.keyboard.press('Escape');
  await closed();
  return names;
};

/** The page zoom's field. */
const zoomField = (page) => partOf(page, 'Page Zoom', 'spinbutton').getByRole('spinbutton');

/** The field for a date format of one's own, and its button. */
const dateFormat = (page) => ({
  field: page.locator('[name="customDateFormatInput"]'),
  save: page.getByRole('button', { name: 'Save', exact: true }),
});

/** The controls for one kind of picture; its own switch comes last but on a phone. */
const pictures = (page, kind, mobile) => {
  const others = ['Lossy', 'Lossless', 'Transparent', 'Animated', 'Quality'].filter(
    (name) => name !== kind
  );
  const card = page
    .locator('div')
    .filter({ has: page.getByText(`${kind} images`, { exact: true }) })
    .filter({ hasNot: page.getByText(new RegExp(`^(${others.join('|')})( images)?$`)) })
    .first();
  const switches = card.getByRole('switch');
  return {
    on: mobile ? switches.first() : switches.last(),
    askAbove: card.getByRole('spinbutton').first(),
    automatic: mobile ? switches.nth(1) : switches.first(),
    automaticAbove: card.getByRole('spinbutton').nth(1),
  };
};

/** The keywords' field, its button, the keywords listed and the way to take one off. */
const keywords = (page) => ({
  field: page.locator('[name="keywordInput"]'),
  save: page
    .locator('form')
    .filter({ has: page.locator('[name="keywordInput"]') })
    .getByRole('button', { name: 'Save' }),
  remove: (word) => partOf(page, `"${word}"`, 'button').getByRole('button').first(),
});

// --- What the settings hold. ---

/** Every setting by its name in the storage, with nothing chosen. */
const DEFAULTS = {
  useSystemTheme: true,
  monochromeMode: false,
  isMarkdown: true,
  editorToolbar: false,
  pageZoom: 100,
  hideActivity: false,
  showPresence: true,
  isPeopleDrawer: true,
  memberSortFilterIndex: 0,
  enterForNewline: false,
  messageLayout: 0,
  messageSpacing: '400',
  pictureNameColors: false,
  hideMembershipEvents: false,
  hideNickAvatarEvents: true,
  mediaAutoLoad: 'always',
  mediaAutoLoadDecided: false,
  urlPreview: true,
  showHiddenEvents: false,
  showRedactedContent: false,
  compactImageAttachmentMessages: true,
  wrapCompactImageAttachmentMessages: false,
  timelineImageThumbnails: true,
  shrinkTimelineImages: true,
  hoverSwapTimelineImageFit: true,
  imageViewerThumbnailGallery: true,
  imageViewerInfoPanel: false,
  imageViewerMetadataPanelTab: 'metadata',
  imageViewerAutoLoadExtraMetadata: false,
  downloadFilenameSuffix: 'generic',
  downloadSaveMode: 'ask',
  showNotifications: true,
  isNotificationSounds: true,
  showNotificationContent: true,
  notificationSettings: {
    defaults: {
      dm: 'notify_loud',
      encrypted_dm: 'notify_loud',
      room: 'show_unread',
      encrypted_room: 'show_unread',
    },
    specials: {
      user_mention: 'notify_loud',
      display_name: 'notify_loud',
      username: 'notify_loud',
      room_mention: 'notify_silent',
      at_room: 'notify_silent',
      keyword: 'notify_silent',
    },
    keywords: [],
    keywordMatchMode: 'whole_word',
  },
  confirmExternalLinks: true,
  encryptedSearchIndex: true,
  recentMentionsIncludeNames: false,
  hour24Clock: false,
  dateFormatString: 'D MMM YYYY',
  timeZone: '',
  syncHiddenMediaLists: true,
  syncRoomNotificationOverrides: true,
  imageCompression: {
    enabled: true,
    quality: 'balanced',
    resolutionRedFlag: true,
    categories: {
      lossy: { enabled: true, askAboveMib: 4, autoAboveMib: null },
      lossless: { enabled: true, askAboveMib: 3.5, autoAboveMib: null },
      transparent: { enabled: true, askAboveMib: 6, autoAboveMib: null },
      animated: { enabled: true, askAboveMib: 2, autoAboveMib: null },
    },
  },
  optimizePackImages: true,
  optimizeAvatars: true,
  developerTools: false,
};

/** The switches that store one value of their own, by the page they are on. */
const SWITCHES = {
  GeneralPage: [
    ['System Theme', 'useSystemTheme'],
    ['Monochrome Mode', 'monochromeMode'],
    ['24-Hour Time Format', 'hour24Clock'],
    ['ENTER for Newline', 'enterForNewline'],
    ['Markdown Formatting', 'isMarkdown'],
    ['Hide Typing & Read Receipts', 'hideActivity'],
    ['Show Presence', 'showPresence'],
  ],
  MessagesPage: [
    ['Name Colors from Profile Pictures', 'pictureNameColors'],
    ['Hide Membership Change', 'hideMembershipEvents'],
    ['Hide Profile Change', 'hideNickAvatarEvents'],
    ['Show Hidden Events', 'showHiddenEvents'],
    ['Show Redacted Content', 'showRedactedContent'],
    ['Url Preview', 'urlPreview'],
    ['Compact Consecutive Image Attachments', 'compactImageAttachmentMessages'],
    ['Wrap Compacted Image Attachments', 'wrapCompactImageAttachmentMessages'],
    ['Use Thumbnails for Timeline Images', 'timelineImageThumbnails'],
    ['Shrink Images to fit', 'shrinkTimelineImages'],
    ['Swap Image Fit on Hover', 'hoverSwapTimelineImageFit'],
    ['Show Image Viewer Gallery', 'imageViewerThumbnailGallery'],
    ['Show Image Viewer Metadata Panel', 'imageViewerInfoPanel'],
    ['Auto Load Image Viewer Extra Metadata', 'imageViewerAutoLoadExtraMetadata'],
  ],
  AccountPage: [['Optimize profile pictures', 'optimizeAvatars']],
  NotificationPage: [
    ['Desktop Notifications', 'showNotifications'],
    ['Show Message Content', 'showNotificationContent'],
    ['Notification Sound', 'isNotificationSounds'],
  ],
  DeveloperToolsPage: [['Enable Developer Tools', 'developerTools']],
};

/** @type {[string, string][]} */
const REGULAR = [
  ['Notify Loud', 'notify_loud'],
  ['Notify Silent', 'notify_silent'],
  ['Show Unread', 'show_unread'],
  ['Ignore', 'ignore'],
];
/** @type {[string, string][]} */
const SPECIAL = [
  ['Notify Loud', 'notify_loud'],
  ['Notify Silent', 'notify_silent'],
  ['Show Ping', 'show_ping'],
  ['Disable', 'disable'],
];

/**
 * The settings that offer a list: where each stores its choice, and what.
 * @type {Record<string, [string, string[], [string, unknown][]][]>}
 */
const CHOICES = {
  MessagesPage: [
    [
      'Message Layout',
      ['messageLayout'],
      [
        ['Modern', 0],
        ['Compact', 1],
      ],
    ],
    [
      'Message Spacing',
      ['messageSpacing'],
      [
        ['None', '0'],
        ['Ultra Small', '100'],
        ['Extra Small', '200'],
        ['Small', '300'],
        ['Normal', '400'],
        ['Large', '500'],
      ],
    ],
    [
      'Unique Download Filenames',
      ['downloadFilenameSuffix'],
      [
        ['Off', 'off'],
        ['Generic names only', 'generic'],
        ['All files', 'all'],
      ],
    ],
  ],
  NotificationPage: [
    ['1-to-1 Chats', ['notificationSettings', 'defaults', 'dm'], REGULAR],
    ['1-to-1 Chats (Encrypted)', ['notificationSettings', 'defaults', 'encrypted_dm'], REGULAR],
    ['Rooms', ['notificationSettings', 'defaults', 'room'], REGULAR],
    ['Rooms (Encrypted)', ['notificationSettings', 'defaults', 'encrypted_room'], REGULAR],
    ['Mention User ID ("@me:test")', ['notificationSettings', 'specials', 'user_mention'], SPECIAL],
    ['Contains Displayname ("Me")', ['notificationSettings', 'specials', 'display_name'], SPECIAL],
    ['Contains Username ("me")', ['notificationSettings', 'specials', 'username'], SPECIAL],
    ['Mention @room', ['notificationSettings', 'specials', 'room_mention'], SPECIAL],
    ['Contains @room', ['notificationSettings', 'specials', 'at_room'], SPECIAL],
    ['Keyword Matches', ['notificationSettings', 'specials', 'keyword'], SPECIAL],
    [
      'Keyword matching',
      ['notificationSettings', 'keywordMatchMode'],
      [
        ['Whole words', 'whole_word'],
        ['Substring', 'substring'],
      ],
    ],
  ],
};

/** The value `settings` have at `path`. */
const at = (settings, path) => path.reduce((held, key) => held[key], settings);

/** `settings` with the value at `path` replaced, everything else as it was. */
const having = (settings, path, value) => {
  const [key, ...rest] = path;
  return { ...settings, [key]: rest.length > 0 ? having(settings[key], rest, value) : value };
};

/** Those that are stored together, as one choice. */
const TOGETHER = [
  ['compactImageAttachmentMessages', 'wrapCompactImageAttachmentMessages'],
  ['mediaAutoLoad', 'mediaAutoLoadDecided'],
];

const isGroup = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `settings`, with what they do not say from `usual`. */
const filled = (settings, usual = DEFAULTS) =>
  Object.fromEntries(
    [...new Set([...Object.keys(usual), ...Object.keys(settings)])].map((key) => [
      key,
      isGroup(usual[key]) ? filled(settings[key] ?? {}, usual[key]) : settings[key] ?? usual[key],
    ])
  );

/** Each single value in `settings`, by its path. */
const values = (settings, path = '') =>
  Object.entries(settings).flatMap(([key, value]) =>
    isGroup(value) ? values(value, `${path}${key}.`) : [[`${path}${key}`, value]]
  );

/**
 * Checks what a page stored, change after change: it reads as `expected`,
 * and nothing is stored that nobody changed, also not as its default. What
 * has a value of its own for each kind of picture is stored a kind at a time.
 */
const checkStored = (page) => {
  const changed = new Set();
  let before = DEFAULTS;
  const was = (path) => new Map(values(before)).get(path);
  return async (expected, message, more = []) => {
    for (const [path, value] of values(expected)) {
      if (JSON.stringify(value) !== JSON.stringify(was(path))) {
        const kind = /^imageCompression\.categories\.\w+\./.exec(path)?.[0];
        const others = kind
          ? values(DEFAULTS).flatMap(([one]) => (one.startsWith(kind) ? [one] : []))
          : TOGETHER.find((one) => one.includes(path)) ?? [];
        [path, ...others].forEach((one) => changed.add(one));
      }
    }
    more.forEach((path) => changed.add(path));
    before = expected;
    // The theme goes by its name, checked where it is chosen.
    const { themeId, ...stored } = await storedSettings(page);
    assert.deepEqual(filled(stored), expected, message);
    assert.deepEqual(
      values(stored).flatMap(([path]) => (changed.has(path) ? [] : [path])),
      [],
      `${message}: stored, although nobody changed it`
    );
  };
};

const browser = await openHarnessBrowser(process.env.SETTINGS_VALUES_TEST_BROWSER ?? 'msedge');
const open = (options) => openValues(browser, origin, options);
/** A browser that lets the page notify, so that the switch for it is there. */
const NOTIFY = { contextOptions: { permissions: ['notifications'] } };
const isOn = (control) => control.getAttribute('aria-checked');

try {
  // --- Nothing is stored by looking; each switch stores its own value, and
  // leaves every other setting unsaid.
  let switches = 0;
  for (const mobile of [false, true]) {
    for (const [settingsPage, rows] of Object.entries(SWITCHES)) {
      const { page, done } = await open({ page: settingsPage, mobile, ...NOTIFY });
      await switchOf(page, rows[0][0]).waitFor();
      assert.equal(await storedSettings(page), null, `${settingsPage} stored something unasked`);
      const holds = checkStored(page);
      for (const [title, key] of rows) {
        const control = switchOf(page, title);
        const byDefault = DEFAULTS[key];
        assert.equal(await isOn(control), String(byDefault), `${title} by default`);
        await control.click();
        assert.equal(await isOn(control), String(!byDefault), `${title} after a press`);
        await holds({ ...DEFAULTS, [key]: !byDefault }, `${title} changed`);
        await control.click();
        await holds(DEFAULTS, `${title} changed back`);
        assert.equal((await storedSettings(page))[key], byDefault, `${title} is a choice now`);
        switches += 1;
      }
      await done();
    }
  }

  // --- Each list offers its options in order, and stores the one chosen.
  let options = 0;
  for (const [settingsPage, rows] of Object.entries(CHOICES)) {
    const { page, done } = await open({ page: settingsPage });
    const holds = checkStored(page);
    for (const [title, path, offered] of rows) {
      await choiceOf(page, title).waitFor();
      const byDefault = offered.find(([, value]) => value === at(DEFAULTS, path));
      assert.equal(await choiceOf(page, title).textContent(), byDefault[0], `${title} by default`);
      assert.deepEqual(
        await optionsOf(page, title),
        offered.map(([name]) => name),
        `${title}'s options`
      );
      // The default last, so that every one is a change, and the next setting
      // starts from the defaults again.
      for (const [name, value] of [...offered.filter((one) => one !== byDefault), byDefault]) {
        await choose(page, title, name);
        assert.equal(await choiceOf(page, title).textContent(), name);
        await holds(having(DEFAULTS, path, value), `${title}: ${name}`);
        options += 1;
      }
    }
    await done();
  }

  // --- Themes: one of the user's own only without the system's, and kept.
  {
    const { page, done } = await open({ page: 'GeneralPage' });
    const theme = choiceOf(page, 'Theme');
    await theme.waitFor();
    assert.ok(await theme.isDisabled(), 'a theme cannot be chosen while the system chooses');
    await switchOf(page, 'System Theme').click();
    await choose(page, 'Theme', 'Dark');
    const { themeId } = await storedSettings(page);
    assert.ok(themeId, 'the theme is stored');
    await checkStored(page)({ ...DEFAULTS, useSystemTheme: false }, 'a theme');
    await page.reload();
    await choiceOf(page, 'Theme').waitFor();
    assert.equal(await choiceOf(page, 'Theme').textContent(), 'Dark');
    await done();
  }

  // --- Page zoom: stored with Enter, as a whole number from 75 to 150.
  {
    const { page, done } = await open({ page: 'GeneralPage' });
    const zoom = zoomField(page);
    const holds = checkStored(page);
    await zoom.fill('120');
    assert.equal(await storedSettings(page), null, 'a zoom only typed is not stored');
    await zoom.press('Escape');
    assert.equal(await zoom.inputValue(), '100', 'Escape puts the zoom back');
    assert.equal(await page.getByTestId('settings-state').textContent(), 'open');
    for (const [typed, kept] of [
      ['120', 120],
      ['20', 75],
      ['900', 150],
      ['99.9', 99],
    ]) {
      await zoom.fill(typed);
      await zoom.press('Enter');
      await holds({ ...DEFAULTS, pageZoom: kept }, `zoom ${typed}`);
      assert.equal(await zoom.inputValue(), String(kept));
    }
    await zoom.fill('');
    await zoom.press('Enter');
    assert.equal((await storedSettings(page)).pageZoom, 99, 'an empty zoom is not stored');
    await done();
  }

  // --- Date format: a listed one at once, one's own with Save.
  {
    const { page, done } = await open({ page: 'GeneralPage' });
    const now = new Date();
    const [year, month, day] = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ];
    const holds = checkStored(page);
    await choose(page, 'Date Format', `${year}-${month}-${day}`);
    await holds({ ...DEFAULTS, dateFormatString: 'YYYY-MM-DD' }, 'a listed date format');
    await choose(page, 'Date Format', 'Custom');
    assert.equal((await storedSettings(page)).dateFormatString, 'YYYY-MM-DD');
    const { field, save } = dateFormat(page);
    assert.equal(await field.inputValue(), 'YYYY-MM-DD');
    assert.ok(await save.isDisabled(), 'nothing to save yet');
    await field.fill('dddd D/M');
    assert.equal((await storedSettings(page)).dateFormatString, 'YYYY-MM-DD');
    await save.click();
    await holds({ ...DEFAULTS, dateFormatString: 'dddd D/M' }, "one's own date format");
    await field.fill('');
    await field.pressSequentially('12345678901234567890');
    assert.equal((await field.inputValue()).length, 16, 'at most 16 characters');
    await done();
  }

  // --- Time zone: offered with developer tools on, in effect without them.
  {
    const first = await open({ page: 'GeneralPage' });
    await switchOf(first.page, 'Show Presence').waitFor();
    assert.equal(await first.page.getByText('Time Zone', { exact: true }).count(), 0);
    await first.done();
    const { page, done } = await open({
      page: 'GeneralPage',
      stored: { settings: { developerTools: true } },
    });
    const zone = async (query, name) => {
      const { list, closed } = await openList(page, 'Time Zone');
      await page.getByPlaceholder('Search time zones…').fill(query);
      await list.getByRole('button', { name }).click();
      await closed();
    };
    await zone('tokyo', /Asia\/Tokyo/);
    assert.equal((await storedSettings(page)).timeZone, 'Asia/Tokyo');
    await zone('', /^System/);
    assert.equal((await storedSettings(page)).timeZone, '');
    await done();
  }

  // --- Media Auto Load outside Android: a choice there answers the question
  // of the first start too.
  {
    const { page, done } = await open({ page: 'MessagesPage' });
    const control = switchOf(page, 'Disable Media Auto Load');
    const holds = checkStored(page);
    await control.click();
    await holds(
      { ...DEFAULTS, mediaAutoLoad: 'never', mediaAutoLoadDecided: true },
      'media not loaded'
    );
    await control.click();
    await holds({ ...DEFAULTS, mediaAutoLoadDecided: true }, 'media loaded again');
    await done();
  }

  // --- Previews in encrypted rooms: each account's own answer.
  {
    const title = 'Url Preview in Encrypted Room';
    const { page, context, done } = await open({ page: 'MessagesPage' });
    assert.equal(await isOn(switchOf(page, title)), 'false');
    await switchOf(page, title).click();
    assert.deepEqual(await storedItem(page, 'encUrlPreview@me:test'), {
      decided: true,
      show: true,
    });
    const other = await open({ page: 'MessagesPage', account: '@other:test', context });
    assert.equal(await isOn(switchOf(other.page, title)), 'false');
    await switchOf(other.page, title).click();
    await switchOf(other.page, title).click();
    assert.deepEqual(await storedItem(page, 'encUrlPreview@other:test'), {
      decided: true,
      show: false,
    });
    assert.equal(await isOn(switchOf(page, title)), 'true');
    assert.equal(await storedSettings(page), null, 'the answer is not among the settings');
    await other.done();
    await done();
  }

  // --- Wrapping needs compact pictures.
  {
    const { page, done } = await open({ page: 'MessagesPage' });
    await switchOf(page, 'Compact Consecutive Image Attachments').click();
    assert.ok(await switchOf(page, 'Wrap Compacted Image Attachments').isDisabled());
    await done();
  }

  // --- Making pictures smaller.
  for (const mobile of [false, true]) {
    const { page, done } = await open({ page: 'MediaUploadsPage', mobile });
    const main = switchOf(page, 'Compress images on upload');
    await main.waitFor();
    assert.equal(await isOn(main), 'true');
    const start = DEFAULTS.imageCompression;
    const check = checkStored(page);
    const holds = (imageCompression, message, more) =>
      check({ ...DEFAULTS, imageCompression }, message, more);
    for (const [name, quality] of [
      ['Smaller', 'smaller'],
      ['Higher quality', 'higher'],
      ['Balanced', 'balanced'],
    ]) {
      await page.getByRole('button', { name, exact: true }).click();
      await holds({ ...start, quality }, name);
    }
    for (const [kind, key] of [
      ['Lossy', 'lossy'],
      ['Lossless', 'lossless'],
      ['Transparent', 'transparent'],
      ['Animated', 'animated'],
    ]) {
      const { askAboveMib } = start.categories[key];
      const { on, askAbove, automatic, automaticAbove } = pictures(page, kind, mobile);
      const kindHolds = (change, message) =>
        holds(having(start, ['categories', key], { ...start.categories[key], ...change }), message);
      assert.equal(await askAbove.inputValue(), String(askAboveMib));
      await askAbove.fill('7.5');
      await kindHolds({ askAboveMib: 7.5 }, `${kind}: ask above`);
      for (const refused of ['0', '-3', '']) {
        await askAbove.fill(refused);
        await kindHolds({ askAboveMib: 7.5 }, `${kind}: "${refused}" is not stored`);
      }
      await askAbove.fill(String(askAboveMib));
      await automatic.click();
      await kindHolds({ autoAboveMib: askAboveMib * 2 }, `${kind}: automatically, to begin with`);
      await automaticAbove.fill('9');
      await kindHolds({ autoAboveMib: 9 }, `${kind}: automatically above`);
      await automatic.click();
      await kindHolds({}, `${kind}: not automatically`);
      await on.click();
      await kindHolds({ enabled: false }, `${kind}: never`);
      assert.equal(await askAbove.count(), 0, `${kind}: no sizes while it is off`);
      await on.click();
      await holds(start, `${kind}: on again`);
    }
    const large = switchOf(page, 'Always ask for very large resolutions');
    await large.click();
    await holds({ ...start, resolutionRedFlag: false }, 'very large resolutions');
    await pictures(page, 'Lossy', mobile).on.click();
    await page.getByRole('button', { name: 'Smaller', exact: true }).click();
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await holds(start, 'Reset', ['imageCompression.enabled']);
    await main.click();
    await holds({ ...start, enabled: false }, 'off');
    assert.equal(await page.getByText('Lossy images', { exact: true }).count(), 0);
    await done();
  }

  // --- Keywords: trimmed, in the order they were added, taken off one by one.
  {
    const { page, done } = await open({ page: 'NotificationPage' });
    const { field, save, remove } = keywords(page);
    const words = async () => (await storedSettings(page))?.notificationSettings.keywords;
    await field.fill('   ');
    await save.click();
    assert.equal(await words(), undefined, 'an empty keyword is not stored');
    await field.fill('  tea time ');
    await save.click();
    assert.equal(await field.inputValue(), '', 'the field is empty for the next');
    await field.fill('Coffee');
    await field.press('Enter');
    assert.deepEqual(await words(), ['tea time', 'Coffee']);
    await remove('tea time').click();
    assert.deepEqual(await words(), ['Coffee']);
    await checkStored(page)(
      having(DEFAULTS, ['notificationSettings', 'keywords'], ['Coffee']),
      'keywords'
    );
    await done();
  }

  // --- Message content cannot be chosen while notifications are off.
  {
    const { page, done } = await open({ page: 'NotificationPage', ...NOTIFY });
    await switchOf(page, 'Desktop Notifications').click();
    assert.ok(await switchOf(page, 'Show Message Content').isDisabled());
    await done();
  }

  // --- What older versions stored is read as what it meant, and what nobody
  // wrote falls back; the next change writes what has a new form in that, and
  // leaves out what is gone.
  {
    const { page, context, done } = await open({
      page: 'MessagesPage',
      stored: {
        settings: {
          messageLayout: 2,
          mediaAutoLoad: false,
          twitterEmoji: true,
          roundAvatars: true,
          followingConversationAvatarStack: true,
          legacyUsernameColor: true,
          imageCompression: { enabled: false, categories: { lossy: { askAboveMib: 9 } } },
          notificationSettings: {
            defaults: { dm: 'ignore' },
            keywords: ['tea'],
            keywordMatchMode: 'fuzzy',
          },
        },
      },
    });
    assert.equal(await choiceOf(page, 'Message Layout').textContent(), 'Modern');
    assert.equal(await isOn(switchOf(page, 'Disable Media Auto Load')), 'true');
    await switchOf(page, 'Show Hidden Events').click();
    assert.deepEqual(await storedSettings(page), {
      messageLayout: 0,
      showHiddenEvents: true,
      mediaAutoLoad: 'never',
      mediaAutoLoadDecided: true,
      imageCompression: { enabled: false, categories: { lossy: { askAboveMib: 9 } } },
      notificationSettings: {
        defaults: { dm: 'ignore' },
        keywords: ['tea'],
        // Not known here, and maybe to another version: it shows as the default.
        keywordMatchMode: 'fuzzy',
      },
    });
    const other = await open({ page: 'NotificationPage', context });
    await keywords(other.page).remove('tea').waitFor();
    for (const [title, shown] of [
      ['1-to-1 Chats', 'Ignore'],
      ['Rooms', 'Show Unread'],
      ['Keyword matching', 'Whole words'],
    ]) {
      assert.equal(await choiceOf(other.page, title).textContent(), shown, title);
    }
    await other.done();
    const uploads = await open({ page: 'MediaUploadsPage', context });
    const compress = switchOf(uploads.page, 'Compress images on upload');
    assert.equal(await isOn(compress), 'false');
    await compress.click();
    assert.equal(await pictures(uploads.page, 'Lossy', false).askAbove.inputValue(), '9');
    await uploads.done();
    await done();
  }

  // --- Another tab's change shows here, and a change here keeps it.
  {
    const { page, context, done } = await open({ page: 'GeneralPage' });
    await switchOf(page, '24-Hour Time Format').waitFor();
    const other = await open({ page: 'GeneralPage', context });
    await switchOf(other.page, '24-Hour Time Format').click();
    await eventually(() => isOn(switchOf(page, '24-Hour Time Format')), 'true');
    await switchOf(page, 'Markdown Formatting').click();
    await checkStored(page)(
      { ...DEFAULTS, hour24Clock: true, isMarkdown: false },
      'a change in each tab'
    );
    await eventually(() => isOn(switchOf(other.page, 'Markdown Formatting')), 'false');
    await other.done();
    await done();
  }

  // --- A storage another tab empties: this one goes on with what it shows, and
  // writes none of it back, not even with the next change.
  {
    const clock = '24-Hour Time Format';
    const { page, context, done } = await open({ page: 'GeneralPage' });
    await switchOf(page, clock).click();
    const other = await open({ page: 'GeneralPage', context });
    await eventually(() => isOn(switchOf(other.page, clock)), 'true');
    // What comes after the clearing has come once this has.
    await other.page.evaluate(() => {
      window.addEventListener('storage', ({ key }) => {
        if (key === 'after') document.body.dataset.heard = 'yes';
      });
    });
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem('after', '1');
    });
    await other.page.waitForFunction(() => document.body.dataset.heard === 'yes');
    assert.equal(await isOn(switchOf(other.page, clock)), 'true');
    assert.equal(await storedSettings(page), null, 'nothing is written back by itself');
    await switchOf(other.page, 'Markdown Formatting').click();
    assert.deepEqual(await storedSettings(page), { isMarkdown: false });
    assert.equal(await isOn(switchOf(other.page, clock)), 'true');
    await other.page.reload();
    await switchOf(other.page, clock).waitFor();
    assert.equal(await isOn(switchOf(other.page, clock)), 'false', 'the next start has no more');
    await other.done();
    await done();
  }

  console.log(JSON.stringify({ passed: true, switches, options }));
} finally {
  await browser.close();
}
