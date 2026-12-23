import test from 'node:test';
import assert from 'node:assert/strict';
import type { Settings } from './settings';

// `settings.ts` is browser code: it reads `localStorage` at import time and
// samples the user agent to pick a platform default. Node has neither, so both
// are stubbed before the module is pulled in. Only the migration is under test
// here — no DOM behavior rides on these stubs.
const store = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    store.set(key, value);
  },
};
globals.window = { navigator: { userAgent: 'node' } };

const loadSettings = async (stored?: Record<string, unknown>): Promise<Settings> => {
  const mod = await import('./settings');
  const { settings } = await import('./preferences/store');
  store.clear();
  if (stored) store.set('settings', JSON.stringify(stored));
  // As at a start: nothing is left of what this page showed before.
  settings.device.forget();
  return mod.getSettings();
};

test('migrates the pre-enum boolean mediaAutoLoad onto the ends of the scale', async () => {
  assert.equal((await loadSettings({ mediaAutoLoad: true })).mediaAutoLoad, 'always');
  assert.equal((await loadSettings({ mediaAutoLoad: false })).mediaAutoLoad, 'never');
});

test('pack optimization defaults on independently of attachment compression and remembers opt-out', async () => {
  assert.equal((await loadSettings()).optimizePackImages, true);
  assert.equal(
    (await loadSettings({ imageCompression: { enabled: false } })).optimizePackImages,
    true
  );
  assert.equal((await loadSettings({ optimizePackImages: false })).optimizePackImages, false);
});

test('keeps a stored mediaAutoLoad mode and falls back to always for anything else', async () => {
  assert.equal((await loadSettings({ mediaAutoLoad: 'unmetered' })).mediaAutoLoad, 'unmetered');
  assert.equal((await loadSettings({ mediaAutoLoad: 'never' })).mediaAutoLoad, 'never');
  assert.equal((await loadSettings({ mediaAutoLoad: 'nonsense' })).mediaAutoLoad, 'always');
  assert.equal((await loadSettings({})).mediaAutoLoad, 'always');
  assert.equal((await loadSettings()).mediaAutoLoad, 'always');
});

test('counts an old explicit opt-out as the prompt already answered', async () => {
  // Turning auto-load off by hand *is* the "never" answer, so the first-run
  // prompt must not offer to undo it.
  assert.equal((await loadSettings({ mediaAutoLoad: false })).mediaAutoLoadDecided, true);
  // The old default is indistinguishable from never having chosen, so those
  // upgraders — and fresh installs — still get asked once.
  assert.equal((await loadSettings({ mediaAutoLoad: true })).mediaAutoLoadDecided, false);
  assert.equal((await loadSettings({})).mediaAutoLoadDecided, false);
  // A recorded answer always wins over what the mode looks like.
  assert.equal(
    (await loadSettings({ mediaAutoLoad: 'never', mediaAutoLoadDecided: false }))
      .mediaAutoLoadDecided,
    false
  );
});

test('loads a blob that still carries the legacy room overrides, without surfacing them', async () => {
  // Per-room overrides moved to their own per-account atom; `getSettings` has
  // to keep reading such a blob, it just must not carry the field forward.
  const settings = await loadSettings({
    notificationSettings: {
      keywords: ['hello'],
      roomOverrides: { '!room:example.org': { muted: true } },
    },
  });
  assert.deepEqual(settings.notificationSettings.keywords, ['hello']);
  assert.equal('roomOverrides' in settings.notificationSettings, false);
});

test('keyword matching defaults to whole words and preserves an explicit substring choice', async () => {
  assert.equal((await loadSettings()).notificationSettings.keywordMatchMode, 'whole_word');
  assert.equal(
    (await loadSettings({ notificationSettings: { keywords: ['test'] } })).notificationSettings
      .keywordMatchMode,
    'whole_word'
  );
  assert.equal(
    (await loadSettings({ notificationSettings: { keywordMatchMode: 'invalid' } }))
      .notificationSettings.keywordMatchMode,
    'whole_word'
  );
  assert.equal(
    (await loadSettings({ notificationSettings: { keywordMatchMode: 'substring' } }))
      .notificationSettings.keywordMatchMode,
    'substring'
  );
});

test('avatar optimization defaults on and keeps an independent opt-out', async () => {
  assert.equal((await loadSettings()).optimizeAvatars, true);
  assert.equal((await loadSettings({ optimizePackImages: false })).optimizeAvatars, true);
  const settings = await loadSettings({ optimizeAvatars: false });
  assert.equal(settings.optimizeAvatars, false);
  assert.equal(settings.optimizePackImages, true);
});

test('drops the retired display choices from stored settings and never writes them back', async () => {
  const mod = await import('./settings');
  const retired = [
    'twitterEmoji',
    'roundAvatars',
    'followingConversationAvatarStack',
    'legacyUsernameColor',
  ];
  const stored = {
    twitterEmoji: false,
    roundAvatars: true,
    followingConversationAvatarStack: false,
    legacyUsernameColor: true,
    hour24Clock: true,
    messageSpacing: '200',
  };
  const settings = await loadSettings(stored);
  retired.forEach((key) => assert.equal(key in settings, false, key));
  // The other choices are kept as they were.
  assert.equal(settings.hour24Clock, true);
  assert.equal(settings.messageSpacing, '200');
  mod.setSettings(settings);
  const written = JSON.parse(store.get('settings') ?? '{}') as Record<string, unknown>;
  retired.forEach((key) => assert.equal(key in written, false, key));
  assert.equal(written.hour24Clock, true);
});

test('reads a stored Bubble layout, or any unknown one, as Modern and keeps Compact', async () => {
  const { MessageLayout } = await import('./settings');
  assert.equal((await loadSettings({ messageLayout: 2 })).messageLayout, MessageLayout.Modern);
  assert.equal((await loadSettings({ messageLayout: 7 })).messageLayout, MessageLayout.Modern);
  assert.equal((await loadSettings({ messageLayout: '1' })).messageLayout, MessageLayout.Modern);
  assert.equal((await loadSettings({ messageLayout: 1 })).messageLayout, MessageLayout.Compact);
  assert.equal((await loadSettings({ messageLayout: 0 })).messageLayout, MessageLayout.Modern);
  assert.equal((await loadSettings()).messageLayout, MessageLayout.Modern);
});
