import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAGES,
  SETTINGS,
  SettingId,
  findSettings,
  isPage,
  layerOf,
  pageInfo,
  rowOf,
  settingInfo,
} from './catalogue';
import { isDeviceSetting } from '../../state/preferences/table';
import type { Platform } from './platform';

const found = (query: string, platform: Platform = 'desktop', developer = false) =>
  findSettings(query, platform, developer).map(({ id }) => id);

test('every setting is on a page there is', () => {
  Object.values(SETTINGS).forEach(({ page }) => assert.ok(isPage(page), page));
  assert.equal(new Set(PAGES.map(({ id }) => id)).size, PAGES.length);
});

test('a setting is found by its name, its section and what it was called before', () => {
  assert.equal(found('dark')[0], 'theme');
  assert.equal(found('proxy')[0], 'proxy');
  assert.ok(found('url preview').includes('previews'));
  assert.ok(found('pre-fetch').includes('prefetch'));
  assert.ok(found('24-hour').includes('clock'));
  assert.deepEqual(found('zzz'), []);
  assert.deepEqual(found('  '), []);
});

test('every word has to be found', () => {
  assert.ok(found('enter key').includes('enterKey'));
  assert.ok(!found('enter zebra').includes('enterKey'));
});

test('only what this kind of app has is found, and the developer page only while it shows', () => {
  assert.ok(found('tray').includes('tray'));
  assert.ok(found('menu bar').includes('tray'), 'what a Mac calls it');
  assert.ok(!found('tray', 'web').includes('tray'));
  assert.ok(!found('tray', 'ios').includes('tray'));
  assert.ok(found('short code', 'ios').includes('uniqueNames'));
  assert.ok(!found('short code', 'android').includes('uniqueNames'));
  assert.ok(!found('access token').includes('token'));
  assert.ok(found('access token', 'desktop', true).includes('token'));
});

test('every setting is found by its own title', () => {
  const everywhere = (Object.keys(SETTINGS) as SettingId[]).filter((id) => !settingInfo(id).inTab);
  everywhere.forEach((id) => {
    const [platform] = settingInfo(id).on ?? ['desktop' as const];
    const ids = findSettings(SETTINGS[id].title, platform, true).map((one) => one.id);
    assert.ok(ids.includes(id), `${id} is not found by "${SETTINGS[id].title}"`);
  });
});

test('a row says that its setting is this device s alone where its page is not', () => {
  const rows = (Object.keys(SETTINGS) as SettingId[]).filter((id) => settingInfo(id).of);
  rows.forEach((id) => {
    const names = settingInfo(id).of ?? [];
    const page = pageInfo(settingInfo(id).page).layer;
    if (page === 'none') return;
    const here = names.every((name) => isDeviceSetting(name));
    assert.equal(layerOf(id) === 'device', here, id);
  });
});

test('each stored setting stands behind one row at most', () => {
  const names = Object.keys(SETTINGS).flatMap((id) => settingInfo(id as SettingId).of ?? []);
  assert.equal(new Set(names).size, names.length);
  assert.equal(rowOf('levels.keyword'), 'levels');
  assert.equal(rowOf('viewerInfo'), undefined);
});
