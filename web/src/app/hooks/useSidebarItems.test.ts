import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  InCinnySpacesContent,
  looseSpaces,
  parseSidebarItems,
  sidebarItemWithout,
} from './useSidebarItems';
import type { Rooms } from '../state/rooms';

const space = (roomId: string): [string, unknown] => [
  roomId,
  { roomId, isSpace: true, membership: 'joined' },
];
const rooms = new Map<unknown, unknown>([
  space('!a:x'),
  space('!b:x'),
  space('!c:x'),
]) as unknown as Rooms;
/** The sidebar of content as another app may have stored it. */
const parse = (content: unknown) =>
  parseSidebarItems(rooms, ['!a:x', '!b:x', '!c:x'], content as InCinnySpacesContent);

test('spaces and folders come in the stored order, then the spaces it does not name', () => {
  const folder = { id: 'f', name: 'Work', content: ['!b:x', '!gone:x'] };
  assert.deepEqual(parse({ sidebar: ['!c:x', folder] }), [
    '!c:x',
    { id: 'f', name: 'Work', content: ['!b:x'] },
    '!a:x',
  ]);
  assert.deepEqual(parse({ shortcut: ['!b:x'] }), ['!b:x', '!a:x', '!c:x']);
  assert.deepEqual(parse(undefined), ['!a:x', '!b:x', '!c:x']);
});

test('entries of an unexpected kind are left out, and the others stay', () => {
  const odd = [null, 7, true, [], {}, { id: 'g' }, { id: 7, content: [] }];
  assert.deepEqual(parse({ sidebar: [...odd, '!b:x'] }), ['!b:x', '!a:x', '!c:x']);
  assert.deepEqual(parse({ sidebar: [{ id: 'f', name: { a: 1 }, content: [null, '!b:x'] }] }), [
    { id: 'f', name: undefined, content: ['!b:x'] },
    '!a:x',
    '!c:x',
  ]);
  ['!b:x', 7, true, { 0: '!b:x' }].forEach((sidebar) =>
    assert.deepEqual(parse({ sidebar }), ['!a:x', '!b:x', '!c:x'])
  );
});

test('a space or folder that is stored twice shows once, where it comes first', () => {
  const folder = { id: 'f', name: undefined, content: ['!b:x', '!a:x', '!b:x'] };
  const again = { id: 'f', content: ['!c:x'] };
  assert.deepEqual(parse({ sidebar: ['!a:x', folder, '!b:x', again, '!a:x'] }), [
    '!a:x',
    { id: 'f', name: undefined, content: ['!b:x'] },
    '!c:x',
  ]);
});

test('the loose spaces keep their places, in whatever order the rooms come', () => {
  const some = { sidebar: ['!b:x'] };
  assert.deepEqual(parseSidebarItems(rooms, ['!c:x', '!b:x', '!a:x'], some), [
    '!b:x',
    '!a:x',
    '!c:x',
  ]);
  assert.deepEqual(looseSpaces(['!c:x', '!b:x', '!a:x'], some), ['!a:x', '!c:x']);
});

test('a space is taken out of its folder, which goes with its last', () => {
  const two = { id: 'f', name: 'Work', content: ['!a:x', '!b:x'] };
  const one = { id: 'g', content: ['!c:x'] };
  assert.deepEqual(sidebarItemWithout([two, '!d:x', one], '!a:x'), [
    { ...two, content: ['!b:x'] },
    '!d:x',
    one,
  ]);
  assert.deepEqual(sidebarItemWithout([two, '!d:x', one], '!c:x'), [two, '!d:x']);
  assert.deepEqual(sidebarItemWithout([two, '!d:x', one], '!d:x'), [two, one]);
  assert.deepEqual(sidebarItemWithout([two, '!d:x', one], 'f'), ['!d:x', one]);
});

test('the spaces that no arrangement names are loose', () => {
  const loose = (content: unknown) =>
    looseSpaces(['!a:x', '!b:x', '!c:x'], content as InCinnySpacesContent);
  assert.deepEqual(loose(undefined), ['!a:x', '!b:x', '!c:x']);
  assert.deepEqual(loose({ sidebar: [null, 7, '!c:x', { id: 'f', content: ['!a:x'] }] }), ['!b:x']);
  assert.deepEqual(loose({ shortcut: ['!b:x'] }), ['!a:x', '!c:x']);
});
