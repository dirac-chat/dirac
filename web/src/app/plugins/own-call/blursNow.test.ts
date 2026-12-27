import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { AccountSettings, SettingsOf } from '../../../backend/protocol.gen';
import { DeviceStore } from '../../state/preferences/deviceStore';
import { Settings } from '../../state/preferences/store';
import { blursNow } from './blursNow';

const ANN = '@ann:example.org';
const BEN = '@ben:example.org';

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

const part = (
  values: Record<string, unknown> = {},
  more: Partial<SettingsOf> = {}
): SettingsOf => ({
  values: values as SettingsOf['values'],
  kept: Object.keys(values).length > 0 ? 'something' : 'nothing',
  settled: true,
  state: 'together',
  differs: [],
  careful: false,
  waiting: false,
  ...more,
});
const says = (you: SettingsOf): AccountSettings => ({
  you,
  youPrivate: part(),
  account: part(),
  accountPrivate: part(),
  keywords: [],
  exploreServers: [],
});

/** A device somebody just signed in on, and whoever follows the setting there. */
const signedIn = () => {
  const settings = new Settings(new DeviceStore());
  settings.layer.accountsAre([ANN]);
  const told: boolean[] = [];
  settings.subscribe('callBlur', () => told.push(blursNow(settings)));
  return { settings, told };
};

test('a new device blurs until it knows what the account has', () => {
  const { settings, told } = signedIn();
  assert.equal(settings.get('callBlur'), false);
  assert.equal(blursNow(settings), true);
  settings.layer.heard(ANN, says(part({ callBlur: true })));
  assert.equal(blursNow(settings), true);
  assert.ok(told.every((blurs) => blurs));
});

test('it stops, and says so, once the account is known to have it off', () => {
  const kept = [part(), part({ theme: 'dark' })];
  kept.forEach((you) => {
    items.clear();
    const { settings, told } = signedIn();
    settings.layer.heard(ANN, says(you));
    assert.equal(blursNow(settings), false);
    assert.equal(told[told.length - 1], false);
  });
});

test('settings that cannot be read here do not blur for good', () => {
  const { settings } = signedIn();
  settings.layer.heard(ANN, says(part({}, { kept: 'unknown', locked: 'newerDirac' })));
  assert.equal(blursNow(settings), false);
});

test('the device goes by what it knew last', () => {
  const { settings } = signedIn();
  settings.layer.heard(ANN, says(part({ theme: 'dark' })));
  assert.equal(blursNow(new Settings(new DeviceStore())), false);
});

test('who switches it off meanwhile is followed at once', () => {
  const { settings, told } = signedIn();
  settings.set('callBlur', true);
  assert.equal(blursNow(settings), true);
  settings.set('callBlur', false);
  assert.equal(blursNow(settings), false);
  assert.equal(told[told.length - 1], false);
});

test('another account that is set up differently hides nothing', () => {
  const { settings } = signedIn();
  settings.layer.accountsAre([ANN, BEN]);
  const theirs = says(part());
  settings.layer.heard(BEN, { ...theirs, account: part({}, { state: 'undecided' }) });
  assert.equal(settings.setInfo('you').state, 'undecided');
  assert.equal(blursNow(settings), true);
});
