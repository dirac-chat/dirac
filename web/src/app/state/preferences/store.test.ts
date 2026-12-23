import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { AccountSettings, SettingsOf } from '../../../backend/protocol.gen';
import { readEncUrlPreview } from '../encUrlPreview';
import { DeviceStore } from './deviceStore';
import { Settings } from './store';
import { SETTING_NAMES, carefulOf, definitionOf, isAccountSetting } from './table';

const ANN = '@ann:example.org';

const items = new Map<string, string>();
const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  },
});
after(() => {
  if (before) Object.defineProperty(globalThis, 'localStorage', before);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});
beforeEach(() => items.clear());

const open = (synced = true) => new Settings(new DeviceStore(), synced);
const old = () => JSON.parse(items.get('settings') ?? '{}') as Record<string, unknown>;

const part = (values: Record<string, unknown> = {}): SettingsOf => ({
  values: values as SettingsOf['values'],
  kept: Object.keys(values).length > 0 ? 'something' : 'nothing',
  state: 'together',
  differs: [],
  careful: false,
  waiting: false,
});
const says = (you = {}, account = {}, accountPrivate = {}): AccountSettings => ({
  you: part(you),
  youPrivate: part(),
  account: part(account),
  accountPrivate: part(accountPrivate),
  keywords: [],
  exploreServers: [],
});

test('without accounts that keep them, all settings are the device s', () => {
  const settings = open(false);
  settings.set('theme', 'dark');
  settings.set('activity', false, ANN);
  settings.set('encryptedPreviews', true, ANN);
  assert.equal(old().hideActivity, true);
  assert.deepEqual(readEncUrlPreview(ANN), { decided: true, show: true });
  assert.equal(settings.setInfo('you').state, 'off');
  assert.deepEqual(settings.info('theme'), {
    kept: 'device',
    chosen: true,
    waiting: false,
    careful: false,
  });
  assert.deepEqual(Array.from(items.keys()).sort(), [`encUrlPreview${ANN}`, 'settings']);
});

test('a page shows what it knew last from its first render on', () => {
  let settings = open();
  assert.equal(settings.get('theme'), 'system');
  settings.set('theme', 'dark');
  assert.equal(settings.get('theme'), 'dark', 'also before the accounts are known');
  settings.layer?.accountsAre([ANN]);
  settings.layer?.heard(ANN, says({ monochrome: true, theme: 'dark' }, { 'levels.dm': 'ignore' }));
  settings = open();
  assert.deepEqual(
    [settings.get('theme'), settings.get('levels.dm', ANN), settings.get('levels.dm')],
    ['dark', 'ignore', 'ignore']
  );
  const kind = settings.get('compress.lossy');
  assert.equal(settings.get('compress.lossy'), kind, 'the same object each time');
  settings.set('monochrome', (on) => !on);
  assert.equal(settings.get('compress.lossy'), kind);
});

test('the first paint and an older version find the theme that shows', () => {
  let settings = open();
  settings.layer?.accountsAre([ANN]);
  settings.layer?.heard(ANN, says({ theme: 'dark' }, {}, { encryptedPreviews: true }));
  assert.deepEqual([old().useSystemTheme, old().themeId], [false, 'dark-theme']);
  assert.deepEqual(readEncUrlPreview(ANN), { decided: true, show: true });
  // An older version ran in between, and the user turned the theme off there.
  items.set('settings', JSON.stringify({ ...old(), useSystemTheme: true, isMarkdown: false }));
  settings = open();
  assert.deepEqual([settings.get('theme'), settings.get('markdown')], ['system', false]);
  // A store that is gone or damaged is no change.
  items.set('settings', '{');
  settings = open();
  assert.equal(settings.get('markdown'), false);
});

test('what the storage lost goes on showing for who is signed in, and for nobody after', () => {
  [true, false].forEach((synced) => {
    items.clear();
    const settings = open(synced);
    settings.someoneIsIn(true);
    settings.set('zoom', 125);
    settings.set('keywords', ['kettle']);
    items.clear();
    settings.reload();
    assert.deepEqual([settings.get('zoom'), settings.get('keywords')], [125, ['kettle']]);
    assert.equal(items.size, 0, 'nothing is written back by itself');
    settings.someoneIsIn(false);
    assert.deepEqual([settings.get('zoom'), settings.get('keywords')], [100, []]);

    // The last sign-out may also be heard of before the storage is emptied.
    settings.someoneIsIn(true);
    settings.set('zoom', 125);
    settings.someoneIsIn(false);
    assert.equal(settings.get('zoom'), 125);
    items.clear();
    settings.reload();
    assert.equal(settings.get('zoom'), 100);
  });
});

test('after the last sign-out the look and the device s own stay, and no more', () => {
  const settings = open();
  settings.set('zoom', 125);
  settings.layer?.accountsAre([ANN]);
  settings.layer?.heard(
    ANN,
    says({ theme: 'dark' }, { 'levels.dm': 'ignore' }, { activity: false })
  );
  settings.set('exploreServers', ['matrix.example.org']);
  assert.deepEqual(old().exploreServers, ['matrix.example.org']);
  settings.layer?.accountsAre([]);
  items.clear();
  settings.emptied();
  assert.deepEqual([settings.get('theme'), settings.get('zoom')], ['dark', 125]);
  assert.deepEqual(settings.get('exploreServers'), []);
  const text = JSON.stringify(Array.from(items));
  assert.ok(!text.includes('example.org'));
  assert.deepEqual([old().themeId, old().hideActivity ?? false], ['dark-theme', false]);
  assert.equal(old().pageZoom, 125);
  const next = open();
  assert.deepEqual([next.get('theme'), next.get('levels.dm')], ['dark', 'notifyLoud']);
});

test('it says of a private setting of the user that it is only careful, until one is chosen', () => {
  const settings = open();
  settings.layer?.accountsAre([ANN]);
  const shut: AccountSettings = {
    ...says(),
    youPrivate: { ...part(), careful: true, locked: 'unverified' },
  };
  settings.layer?.heard(ANN, shut);
  const info = () => {
    const { careful, chosen, locked } = settings.info('askBeforeLinks');
    return { careful, chosen, locked };
  };
  assert.deepEqual(info(), { careful: true, chosen: false, locked: 'unverified' });
  assert.equal(settings.info('theme').careful, false, 'the others have no careful side');
  settings.set('askBeforeLinks', false);
  assert.deepEqual(info(), { careful: false, chosen: true, locked: 'unverified' });
  // What shows without a choice is the careful side, so nothing else is to be done for it.
  SETTING_NAMES.filter((name) => !isAccountSetting(name)).forEach((name) => {
    const side = carefulOf(name);
    if (side !== undefined) assert.equal(definitionOf(name).fallback(), side, name);
  });
});
