import test from 'node:test';
import assert from 'node:assert/strict';
import type { ArrangeParams, ArrangedPlace } from '../../../../backend/protocol.gen';
import type { SidebarItems } from '../../../hooks/useSidebarItems';
import { arrangedContent } from '../../../../../tests/support/arrange';
import { arranged, dropKinds, dropLine, droppedAt, sameItems, stepped } from './arrangeItems';

const folder = { id: 'f', name: 'Work', content: ['c', 'd'] };
const items: SidebarItems = ['a', 'b', folder, 'e'];
const none = new Set<string>();
const opened = new Set(['f']);

const PLACES: ArrangedPlace[] = [
  { t: 'out' },
  { t: 'on' },
  { t: 'into', folder: 'f' },
  { t: 'into', folder: 'gone' },
  ...['a', 'b', 'c', 'd', 'e', 'f'].flatMap((other): ArrangedPlace[] => [
    { t: 'before', other },
    { t: 'after', other },
  ]),
  { t: 'together', other: 'a', folder: 'new' },
  { t: 'together', other: 'e', folder: 'new' },
];

test('a move shows what the account will have, and once made it changes nothing', () => {
  ['a', 'b', 'c', 'e', 'f'].forEach((item) =>
    PLACES.forEach((to) => {
      const names = 'other' in to ? to.other : 'folder' in to && to.folder;
      if (names === item || names === 'gone') return;
      // A folder is not dropped among its own spaces.
      if (item === 'f' && ['c', 'd'].includes(String(names))) return;
      const asked = { list: 'spaces', item, to } as ArrangeParams;
      const kept = structuredClone({ sidebar: items });
      const { sidebar } = arrangedContent(kept, asked) as { sidebar: SidebarItems };
      const what = `${item} ${JSON.stringify(to)}`;
      const moved = arranged(items, item, to);
      // The backend may add to a folder what is in it: the page never asks that.
      if (!(item === 'c' && to.t === 'into')) assert.deepEqual(moved, sidebar, what);
      assert.deepEqual(arranged(moved, item, to), moved, `${what}, again`);
    })
  );
  assert.deepEqual(items, ['a', 'b', { id: 'f', name: 'Work', content: ['c', 'd'] }, 'e']);
});

test('a move that names what is not there changes nothing', () => {
  assert.equal(arranged(items, 'gone', { t: 'before', other: 'a' }), items);
  assert.equal(arranged(items, 'a', { t: 'after', other: 'gone' }), items);
  assert.equal(arranged(items, 'a', { t: 'into', folder: 'gone' }), items);
  assert.equal(arranged(items, 'a', { t: 'together', other: 'gone', folder: 'new' }), items);
});

test('a folder goes with its last space, and joins another as a whole', () => {
  const two: SidebarItems = ['a', { id: 'g', content: ['b'] }, folder];
  assert.deepEqual(arranged(two, 'b', { t: 'after', other: 'a' }), ['a', 'b', folder]);
  assert.deepEqual(arranged(two, 'g', { t: 'into', folder: 'f' }), [
    'a',
    { ...folder, content: ['c', 'd', 'b'] },
  ]);
});

test('what a drop can do depends on what is held and what is under it', () => {
  const sides = ['reorder-above', 'reorder-below'];
  const all = [...sides, 'make-child'];
  assert.deepEqual(dropKinds(items, none, 'a', 'a'), []);
  assert.deepEqual(dropKinds(items, none, 'a', 'b'), all, 'a space on a space');
  assert.deepEqual(dropKinds(items, none, 'f', 'a'), all, 'a space on a closed folder');
  assert.deepEqual(dropKinds(items, none, 'a', 'f'), sides, 'a folder on a space');
  assert.deepEqual(dropKinds([...items, { ...folder, id: 'g' }], none, 'g', 'f'), all);
  assert.deepEqual(dropKinds(items, opened, 'f', 'a'), sides, 'a space on an open folder');
  assert.deepEqual(dropKinds(items, opened, 'c', 'a'), sides, 'a space on one in a folder');
});

test('the line for a drop stands between the two it goes between', () => {
  const below = (target: string, open = none) => dropLine(items, open, target, 'reorder-below');
  assert.deepEqual(below('a'), { target: 'b', kind: 'reorder-above' });
  assert.deepEqual(below('b'), { target: 'f', kind: 'reorder-above' });
  assert.deepEqual(below('f'), { target: 'e', kind: 'reorder-above' });
  assert.deepEqual(below('f', opened), { target: 'c', kind: 'reorder-above' });
  assert.deepEqual(below('c', opened), { target: 'd', kind: 'reorder-above' });
  assert.deepEqual(below('d', opened), { target: 'd', kind: 'reorder-below' });
  assert.deepEqual(below('e'), { target: 'e', kind: 'reorder-below' });
  assert.deepEqual(dropLine(items, none, 'a', 'make-child'), { target: 'a', kind: 'make-child' });
});

test('a drop on the middle makes a folder of two spaces, or fills one', () => {
  const together = { t: 'together', other: 'a', folder: 'new' };
  assert.deepEqual(droppedAt(items, 'a', 'make-child', 'new'), together);
  assert.deepEqual(droppedAt(items, 'f', 'make-child', 'new'), { t: 'into', folder: 'f' });
  assert.deepEqual(droppedAt(items, 'a', 'reorder-above', 'new'), { t: 'before', other: 'a' });
  assert.deepEqual(droppedAt(items, 'e', 'reorder-below', 'new'), { t: 'after', other: 'e' });
});

test('a step goes past a folder as a whole, and stays within one', () => {
  assert.deepEqual(stepped(items, 'b', 'down'), { t: 'after', other: 'f' });
  assert.deepEqual(stepped(items, 'e', 'up'), { t: 'before', other: 'f' });
  assert.deepEqual(stepped(items, 'f', 'up'), { t: 'before', other: 'b' });
  assert.deepEqual(stepped(items, 'd', 'up'), { t: 'before', other: 'c' });
  [
    ['a', 'up'],
    ['e', 'down'],
    ['c', 'up'],
    ['d', 'down'],
    ['gone', 'up'],
  ].forEach(([id, direction]) =>
    assert.equal(stepped(items, id, direction as 'up' | 'down'), undefined, `${id} ${direction}`)
  );
});

test('the same items are the same, in the same order only', () => {
  assert.equal(sameItems(items, structuredClone(items)), true);
  assert.equal(sameItems(items, ['b', 'a', folder, 'e']), false);
});
