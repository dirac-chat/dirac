import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { SETTINGS } from '../../../backend/protocol.gen';
import { SettingsStore } from './store';
import { SETTING_NAMES, definitionOf, isAccountSetting, partOf } from './table';
import type { SettingName } from './values';

class MemoryStorage {
  items = new Map<string, string>();

  refuse = false;

  getItem(key: string) {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    if (this.refuse) throw new Error('full');
    this.items.set(key, value);
  }
}

const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
afterEach(() => {
  if (before) Object.defineProperty(globalThis, 'localStorage', before);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

const open = (stored?: unknown) => {
  const storage = new MemoryStorage();
  if (stored !== undefined) {
    storage.items.set('settings', typeof stored === 'string' ? stored : JSON.stringify(stored));
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  const kept = () => JSON.parse(storage.items.get('settings') ?? 'null') as Record<string, unknown>;
  return { storage, store: new SettingsStore(), kept };
};

/** Every value a version before this one wrote at its first change. */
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
  showHiddenEvents: false,
  showRedactedContent: false,
  mediaAutoLoad: 'always',
  mediaAutoLoadDecided: false,
  urlPreview: true,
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
  syncHiddenMediaLists: true,
  syncRoomNotificationOverrides: true,
  hour24Clock: false,
  dateFormatString: 'D MMM YYYY',
  timeZone: '',
  developerTools: false,
  optimizePackImages: true,
  optimizeAvatars: true,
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
};

/** One with every setting changed. */
const CHOSEN = {
  ...DEFAULTS,
  useSystemTheme: false,
  themeId: 'dark-theme',
  monochromeMode: true,
  isMarkdown: false,
  editorToolbar: true,
  pageZoom: 125,
  hideActivity: true,
  showPresence: false,
  isPeopleDrawer: false,
  memberSortFilterIndex: 2,
  enterForNewline: true,
  messageLayout: 1,
  messageSpacing: '100',
  pictureNameColors: true,
  hideMembershipEvents: true,
  hideNickAvatarEvents: false,
  showHiddenEvents: true,
  showRedactedContent: true,
  mediaAutoLoad: 'unmetered',
  mediaAutoLoadDecided: true,
  urlPreview: false,
  wrapCompactImageAttachmentMessages: true,
  imageViewerMetadataPanelTab: 'character-card',
  downloadFilenameSuffix: 'off',
  downloadSaveMode: 'default',
  notificationSettings: {
    defaults: {
      dm: 'notify_silent',
      encrypted_dm: 'ignore',
      room: 'notify_loud',
      encrypted_room: 'ignore',
    },
    specials: {
      user_mention: 'show_ping',
      display_name: 'disable',
      username: 'disable',
      room_mention: 'notify_loud',
      at_room: 'show_ping',
      keyword: 'notify_loud',
    },
    keywords: ['tea', 'Kettle'],
    keywordMatchMode: 'substring',
  },
  confirmExternalLinks: false,
  hour24Clock: true,
  dateFormatString: 'YYYY-MM-DD',
  timeZone: 'America/New_York',
  imageCompression: {
    ...DEFAULTS.imageCompression,
    quality: 'higher',
    categories: {
      ...DEFAULTS.imageCompression.categories,
      lossy: { enabled: false, askAboveMib: 3.3, autoAboveMib: 8 },
    },
  },
};

test('every setting the accounts keep has a definition, in the part the backend says', () => {
  Object.entries(SETTINGS).forEach(([name, { part }]) => {
    assert.ok(SETTING_NAMES.includes(name as SettingName), name);
    assert.equal(partOf(name as SettingName), part);
  });
  assert.equal(partOf('keywords'), 'accountPrivate');
  assert.equal(partOf('zoom'), undefined);
  assert.ok(isAccountSetting('activity') && !isAccountSetting('askBeforeLinks'));
});

test('a default is a value its own check takes', () => {
  SETTING_NAMES.forEach((name) => {
    const { fallback, check } = definitionOf(name);
    assert.deepEqual(check(fallback()), fallback(), name);
  });
});

test('with nothing stored, and with every default stored, each setting is its default', () => {
  [undefined, DEFAULTS].forEach((stored) => {
    const { store } = open(stored);
    SETTING_NAMES.forEach((name) =>
      assert.deepEqual(store.get(name), definitionOf(name).fallback(), name)
    );
  });
});

test('what an earlier version stored is read', () => {
  const { store } = open(CHOSEN);
  assert.deepEqual(
    {
      theme: store.get('theme'),
      zoom: store.get('zoom'),
      layout: store.get('messageLayout'),
      membership: store.get('showMembership'),
      profiles: store.get('showProfileChanges'),
      activity: store.get('activity'),
      asks: store.get('askBeforeLinks'),
      rows: store.get('pictureRows'),
      load: store.get('mediaAutoLoad'),
      dm: store.get('levels.dm'),
      atRoom: store.get('levels.atRoom'),
      keywords: store.get('keywords'),
      match: store.get('keywordMatch'),
      lossy: store.get('compress.lossy'),
      date: store.get('dateFormat'),
    },
    {
      theme: 'dark',
      zoom: 125,
      layout: 'compact',
      membership: false,
      profiles: true,
      activity: false,
      asks: false,
      rows: 'wrapped',
      load: 'unmetered',
      dm: 'notifySilent',
      atRoom: 'showPing',
      keywords: ['tea', 'Kettle'],
      match: 'substring',
      lossy: { on: false, askAbove: 3460301, autoAbove: 8 * 1024 * 1024 },
      date: 'YYYY-MM-DD',
    }
  );
});

test('each setting written back as it is leaves what an earlier version reads', () => {
  const { store, kept } = open(CHOSEN);
  const write = <K extends SettingName>(name: K) => store.set(name, store.get(name) as never);
  // The theme under the system's is only written with the old pages.
  SETTING_NAMES.filter((name) => !name.startsWith('themeWhen')).forEach(write);
  assert.deepEqual(kept(), CHOSEN);
});

test('the shapes of still earlier versions', () => {
  const { store, kept } = open({
    twitterEmoji: true,
    legacyUsernameColor: false,
    messageLayout: 2,
    mediaAutoLoad: false,
    darkThemeId: 'butter-theme',
    somethingNewer: { a: 1 },
    notificationSettings: { keywords: ['tea', 'tea', ' ', 7], roomOverrides: { '!r': {} } },
  });
  assert.equal(store.get('messageLayout'), 'modern');
  assert.equal(store.get('mediaAutoLoad'), 'never');
  assert.equal(store.get('mediaAutoLoadAnswered'), true);
  assert.equal(store.get('theme'), 'system');
  assert.deepEqual(store.get('keywords'), ['tea']);
  assert.deepEqual(store.oldRoomOverrides(), { '!r': {} });
  store.set('clock24', true);
  assert.deepEqual(kept(), {
    messageLayout: 0,
    mediaAutoLoad: 'never',
    mediaAutoLoadDecided: true,
    darkThemeId: 'butter-theme',
    somethingNewer: { a: 1 },
    notificationSettings: { keywords: ['tea', 'tea', ' ', 7] },
    hour24Clock: true,
  });
});

test('a theme under the system that is the same for both is that theme', () => {
  assert.equal(open({ lightThemeId: 'dark-theme' }).store.get('theme'), 'dark');
  assert.equal(open({ darkThemeId: 'light-theme' }).store.get('theme'), 'light');
  const { store, kept } = open({ useSystemTheme: true, lightThemeId: 'dark-theme' });
  store.set('theme', 'system');
  assert.equal(store.get('theme'), 'system');
  assert.deepEqual(kept(), { useSystemTheme: true });
});

test('a damaged store starts with the defaults, and the next change repairs it', () => {
  ['', 'undefined', 'null', '{"themeId":', '[1]', '7', '"text"'].forEach((stored) => {
    const { store, kept } = open(stored);
    SETTING_NAMES.forEach((name) =>
      assert.deepEqual(store.get(name), definitionOf(name).fallback(), `${stored} ${name}`)
    );
    store.set('clock24', true);
    assert.deepEqual(kept(), { hour24Clock: true });
  });
});

test('values no version knows are their defaults, and stay until that setting is changed', () => {
  const strange = {
    pageZoom: null,
    messageSpacing: '700',
    hideActivity: 'yes',
    dateFormatString: '',
    timeZone: 'x'.repeat(201),
    notificationSettings: { defaults: null, specials: { keyword: 'shout' }, keywords: { a: 1 } },
    imageCompression: { categories: { lossy: null, animated: { askAboveMib: -1 } } },
    memberSortFilterIndex: 9,
  };
  const { store, kept } = open(strange);
  SETTING_NAMES.forEach((name) =>
    assert.deepEqual(store.get(name), definitionOf(name).fallback(), name)
  );
  store.set('zoom', 90);
  assert.deepEqual(kept(), { ...strange, pageZoom: 90 });
});

test('a change writes over nothing another tab changed', () => {
  const { store, storage, kept } = open({ pageZoom: 90 });
  assert.equal(store.get('clock24'), false);
  storage.items.set('settings', JSON.stringify({ pageZoom: 90, hour24Clock: true }));
  store.set('zoom', 110);
  assert.deepEqual(kept(), { pageZoom: 110, hour24Clock: true });
  assert.equal(store.get('clock24'), true);
});

test('only what changed is told, and an equal value keeps its identity', () => {
  const { store, storage } = open(CHOSEN);
  const heard: string[] = [];
  SETTING_NAMES.forEach((name) => {
    store.get(name);
    store.subscribe(name, () => heard.push(name));
  });
  const words = store.get('keywords');
  storage.items.set('settings', JSON.stringify({ ...CHOSEN, pageZoom: 80 }));
  store.reload();
  assert.deepEqual(heard, ['zoom']);
  assert.equal(store.get('keywords'), words);
});

test('a storage that is cleared is taken in at once, and old values are not written back', () => {
  const { store, storage, kept } = open(CHOSEN);
  assert.equal(store.get('zoom'), 125);
  storage.items.clear();
  store.reload();
  assert.equal(store.get('zoom'), 100);
  store.set('clock24', true);
  assert.deepEqual(kept(), { hour24Clock: true });
});

test('what the storage refuses holds in the page and goes with the next change', () => {
  const { store, storage, kept } = open({});
  storage.refuse = true;
  store.set('zoom', 110);
  store.set('clock24', (on) => !on);
  assert.equal(store.get('zoom'), 110);
  assert.equal(store.get('clock24'), true);
  storage.refuse = false;
  store.set('markdown', false);
  assert.deepEqual(kept(), { pageZoom: 110, hour24Clock: true, isMarkdown: false });
});

test('without any storage the settings still work', () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => {
      throw new Error('denied');
    },
  });
  const store = new SettingsStore();
  store.set('zoom', 110);
  store.set('clock24', true);
  assert.equal(store.get('zoom'), 110);
  assert.equal(store.get('clock24'), true);
});

test('several at once, and back to the defaults', () => {
  const { store } = open({});
  store.setAll({ compress: false, 'compress.quality': 'smaller' });
  assert.equal(store.get('compress'), false);
  store.reset(['compress', 'compress.quality']);
  assert.equal(store.get('compress'), true);
  assert.equal(store.get('compress.quality'), 'balanced');
});
