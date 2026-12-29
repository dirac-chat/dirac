import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { SETTINGS } from '../../../backend/protocol.gen';
import { DeviceStore } from './deviceStore';
import { forgetUnreadable } from './oldStore';
import { type OldStore, SETTING_NAMES, definitionOf, isAccountSetting, partOf } from './table';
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

  removeItem(key: string) {
    this.items.delete(key);
  }
}

const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
afterEach(() => {
  if (before) Object.defineProperty(globalThis, 'localStorage', before);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

const isPlain = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const open = (stored?: unknown) => {
  const storage = new MemoryStorage();
  if (stored !== undefined) {
    storage.items.set('settings', typeof stored === 'string' ? stored : JSON.stringify(stored));
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  const kept = () => JSON.parse(storage.items.get('settings') ?? 'null') as Record<string, unknown>;
  return { storage, store: new DeviceStore(), kept };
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
  exploreServers: ['two.example', 'one.example'],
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
  callOwnTile: false,
  callReactions: false,
  callWaitTimes: true,
  callSounds: false,
  callBlur: true,
  callSoundsVolume: 30,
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

test('the mode without any pictures is "never" to an earlier version', () => {
  // How versions up to 2.0.0-alpha.27 read what is stored: a word they do not
  // know becomes the default, which loads everything.
  const asBefore = ({ mediaAutoLoad: said }: Record<string, unknown>) => {
    if (said === false) return 'never';
    if (said === true) return 'always';
    return said === 'always' || said === 'unmetered' || said === 'never' ? said : 'always';
  };
  const { store, kept } = open({ mediaAutoLoad: 'always', somethingNewer: 1 });
  store.set('mediaAutoLoad', 'nothing');
  assert.equal(store.get('mediaAutoLoad'), 'nothing');
  const strict = kept();
  assert.equal(asBefore(strict), 'never');
  // It is still that when it is read again, and after another setting changed.
  const next = open(strict);
  assert.equal(next.store.get('mediaAutoLoad'), 'nothing');
  next.store.set('clock24', true);
  assert.equal(open(next.kept()).store.get('mediaAutoLoad'), 'nothing');

  // What the user chose in an earlier version counts.
  (['always', 'unmetered'] as const).forEach((mode) => {
    assert.equal(open({ ...strict, mediaAutoLoad: mode }).store.get('mediaAutoLoad'), mode);
  });
  // The other modes leave nothing of it behind.
  (['always', 'unmetered', 'never'] as const).forEach((mode) => {
    const last = open(strict);
    last.store.set('mediaAutoLoad', mode);
    assert.deepEqual(last.kept(), { mediaAutoLoad: mode, somethingNewer: 1 });
  });
  // Who has "never" keeps exactly that.
  assert.equal(open({ mediaAutoLoad: 'never' }).store.get('mediaAutoLoad'), 'never');
  assert.equal(open({ mediaAutoLoad: false }).store.get('mediaAutoLoad'), 'never');
});

test('a theme under the system that is the same for both is that theme', () => {
  assert.equal(open({ lightThemeId: 'dark-theme' }).store.get('theme'), 'dark');
  assert.equal(open({ darkThemeId: 'light-theme' }).store.get('theme'), 'light');
  const { store, kept } = open({ useSystemTheme: true, lightThemeId: 'dark-theme' });
  store.set('theme', 'system');
  assert.equal(store.get('theme'), 'system');
  assert.deepEqual(kept(), { useSystemTheme: true });
});

test('a store that cannot be read gives the defaults, and is kept aside at the first change', () => {
  ['', 'undefined', 'null', '{"themeId":', '[1]', '7', '"text"'].forEach((stored) => {
    const { store, storage, kept } = open(stored);
    SETTING_NAMES.forEach((name) => {
      assert.deepEqual(store.get(name), definitionOf(name).fallback(), `${stored} ${name}`);
      assert.equal(store.says(name), false);
      store.subscribe(name, () => undefined);
    });
    store.reload();
    assert.deepEqual(Array.from(storage.items), [['settings', stored]], 'a start writes nothing');
    store.set('clock24', true);
    assert.deepEqual(kept(), { hour24Clock: true });
    assert.equal(storage.items.get('settingsUnreadable'), stored === '' ? undefined : stored);
    store.set('clock24', false);
    assert.deepEqual(kept(), { hour24Clock: false });
    assert.equal(storage.items.get('settingsUnreadable'), stored === '' ? undefined : stored);
    // It may hold an account's keywords, and goes when one signs out.
    forgetUnreadable();
    assert.ok(!storage.items.has('settingsUnreadable'));
    assert.deepEqual(kept(), { hour24Clock: false });
  });
});

test('a value of a wrong shape is its default, and every other holds', () => {
  const wrong = [null, 0, -1, 'x', [], [null], {}, { v: 1 }];
  const { store: right } = open(CHOSEN);
  const chosen = new Map(SETTING_NAMES.map((name) => [name, right.get(name)]));
  /** Every place in the stored object, those inside of others too. */
  const places = (value: unknown, path: string[] = []): string[][] => {
    const inner = isPlain(value)
      ? Object.entries(value).flatMap(([name, one]) => places(one, [...path, name]))
      : [];
    return path.length > 0 ? [path, ...inner] : inner;
  };
  const put = (value: unknown, [name, ...rest]: string[], to: unknown): unknown =>
    name === undefined
      ? to
      : { ...(value as object), [name]: put((value as OldStore)[name], rest, to) };
  places(CHOSEN).forEach((path) =>
    wrong.forEach((value) => {
      const stored = JSON.stringify(put(CHOSEN, path, value));
      const { store, storage } = open(stored);
      const lost = SETTING_NAMES.filter((name) => {
        const now = store.get(name);
        assert.deepEqual(definitionOf(name).check(now as never), now, `${name} in ${stored}`);
        return JSON.stringify(now) !== JSON.stringify(chosen.get(name));
      });
      const what = `${path.join('.')} as ${JSON.stringify(value)}: ${lost.join()}`;
      if (path[0] === 'notificationSettings') {
        assert.ok(
          lost.every((name) => /^(levels\.|keyword)/.test(name)),
          what
        );
      } else if (path[0] === 'imageCompression') {
        assert.ok(
          lost.every((name) => name.startsWith('compress')),
          what
        );
      }
      if (!isPlain(path.reduce<unknown>((soFar, name) => (soFar as OldStore)[name], CHOSEN))) {
        // Two where one stored value says two things.
        assert.ok(lost.length <= 2, what);
      }
      assert.equal(storage.items.get('settings'), stored, 'nothing is written');
    })
  );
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

test('a storage that is lost changes nothing that shows, and old values are not written back', () => {
  [null, '{', 'null', '[]'].forEach((left) => {
    const { store, storage, kept } = open(CHOSEN);
    const heard: string[] = [];
    SETTING_NAMES.forEach((name) => {
      store.get(name);
      store.subscribe(name, () => heard.push(name));
    });
    storage.items.clear();
    if (left !== null) storage.items.set('settings', left);
    store.reload();
    assert.deepEqual(heard, []);
    assert.equal(store.get('zoom'), 125);
    // It is not said to be chosen: no account is offered it.
    assert.equal(store.says('zoom'), false);

    store.set('markdown', (on) => !on);
    assert.deepEqual(heard, ['markdown']);
    assert.deepEqual(Object.keys(kept()), ['isMarkdown']);
    assert.equal(store.get('zoom'), 125);

    // What another tab stores from now on counts, the default included.
    storage.items.set('settings', JSON.stringify({ pageZoom: 100 }));
    store.reload();
    assert.equal(store.get('zoom'), 100);
  });
});

test('a storage lost without a word changes nothing that shows with the next change', () => {
  const { store, storage, kept } = open(CHOSEN);
  const heard: string[] = [];
  SETTING_NAMES.forEach((name) => {
    store.get(name);
    store.subscribe(name, () => heard.push(name));
  });
  storage.items.clear();
  store.set('markdown', (on) => !on);
  store.set('developerTools', (on) => !on);
  assert.deepEqual(heard, ['markdown', 'developerTools']);
  assert.equal(store.get('zoom'), 125);
  assert.deepEqual(Object.keys(kept()).sort(), ['developerTools', 'isMarkdown']);
});

test('what the storage lost is gone once the page is to forget it', () => {
  const { store, storage, kept } = open(CHOSEN);
  assert.equal(store.get('zoom'), 125);
  storage.items.clear();
  store.reload();
  store.forget();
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
  const store = new DeviceStore();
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
