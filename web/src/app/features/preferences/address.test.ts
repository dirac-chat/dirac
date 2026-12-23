import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SettingsAddress,
  searchWithoutSettings,
  settingsAddress,
  withSettings,
  withoutSettings,
} from './address';

const room = { pathname: '/home/!abc:example.org/', search: '?thread=$t1', hash: '' };
const searchOf = (path: string) => new URL(path, 'https://app.example').search;
const bare = (address: SettingsAddress | undefined) =>
  address && Object.fromEntries(Object.entries(address).filter(([, value]) => value !== undefined));

test('the settings open over a page and leave it as it was', () => {
  const path = withSettings(room, { page: 'appearance', at: 'zoom' });
  assert.equal(settingsAddress(room.search), undefined);
  assert.deepEqual(bare(settingsAddress(searchOf(path))), { page: 'appearance', at: 'zoom' });
  assert.equal(new URL(path, 'https://app.example').searchParams.get('thread'), '$t1');
  assert.equal(
    withoutSettings({ ...room, search: searchOf(path) }),
    '/home/!abc:example.org/?thread=%24t1'
  );
});

test('a query without the settings stays exactly as it is', () => {
  assert.equal(searchWithoutSettings('?thread=$t1&x'), '?thread=$t1&x');
  assert.equal(searchWithoutSettings(''), '');
  assert.equal(searchWithoutSettings('?settings=menu'), '');
});

test('the menu of a phone has an address of its own', () => {
  const path = withSettings({ pathname: '/home/', search: '', hash: '' }, {});
  assert.equal(path, '/home/?settings=menu');
  assert.deepEqual(bare(settingsAddress(searchOf(path))), {});
});

test('another page drops what the last one had', () => {
  const first = searchOf(
    withSettings(room, { page: 'privacy', account: '@b:x.org', at: 'people' })
  );
  const second = settingsAddress(
    searchOf(withSettings({ ...room, search: first }, { page: 'media' }))
  );
  assert.deepEqual(bare(second), { page: 'media' });
});

test('a room has its own pages, and a link remembers one page to go back to', () => {
  const from: SettingsAddress = {
    room: '!r:example.org',
    page: 'mine-media',
    from: { page: 'about' },
  };
  const address = settingsAddress(
    searchOf(withSettings(room, { page: 'storage', at: 'index', from }))
  );
  assert.equal(address?.page, 'storage');
  assert.deepEqual(bare(address?.from), { room: '!r:example.org', page: 'mine-media' });
});

test('an unknown page or setting opens the settings without it', () => {
  assert.deepEqual(bare(settingsAddress('?settings=gone&settingsAt=nothing')), {});
  // One's own pages are no room's, and the other way round.
  assert.deepEqual(bare(settingsAddress('?settings=mine-media')), {});
  assert.deepEqual(bare(settingsAddress('?settings=media&settingsRoom=!r:x.org')), {
    room: '!r:x.org',
  });
});
