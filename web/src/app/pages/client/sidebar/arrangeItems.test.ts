import test from 'node:test';
import assert from 'node:assert/strict';
import type { ArrangeParams, ArrangedPlace } from '../../../../backend/protocol.gen';
import type { SidebarItems } from '../../../hooks/useSidebarItems';
import { arrangedContent } from '../../../../../tests/support/arrange';
import { arranged, dropKinds, droppedAt, edgeOf, sameItems, stepped } from './arrangeItems';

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

test('a folder makes one with a space it is dropped on, the space first', () => {
  const to: ArrangedPlace = { t: 'together', other: 'a', folder: 'new' };
  assert.deepEqual(arranged(items, 'f', to), [{ id: 'new', content: ['a', 'c', 'd'] }, 'b', 'e']);
});

test('a folder put among the spaces of another leaves its own there', () => {
  const two: SidebarItems = [{ id: 'g', content: ['a', 'b'] }, folder];
  assert.deepEqual(arranged(two, 'g', { t: 'after', other: 'c' }), [
    { ...folder, content: ['c', 'a', 'b', 'd'] },
  ]);
  assert.deepEqual(arranged(two, 'g', { t: 'before', other: 'c' }), [
    { ...folder, content: ['a', 'b', 'c', 'd'] },
  ]);
});

test('what a drop can do depends on what is under it, not on what is held', () => {
  const sides = ['reorder-above', 'reorder-below'];
  const all = [...sides, 'make-child'];
  assert.deepEqual(dropKinds(items, 'a', 'a'), []);
  assert.deepEqual(dropKinds(items, 'a', 'b'), all, 'a space on a space');
  assert.deepEqual(dropKinds(items, 'f', 'a'), all, 'a space on a closed folder');
  assert.deepEqual(dropKinds(items, 'a', 'f'), all, 'a folder on a space');
  assert.deepEqual(dropKinds([...items, { ...folder, id: 'g' }], 'g', 'f'), all);
  assert.deepEqual(dropKinds(items, 'c', 'a'), sides, 'a space on one in a folder');
  assert.deepEqual(dropKinds(items, 'c', 'd'), sides, 'one of the same folder');
});

test('at the edges of an open folder a drop goes beside it as a whole', () => {
  const above = edgeOf('f', 'above');
  const below = edgeOf('f', 'below');
  assert.deepEqual(dropKinds(items, above, 'a'), ['reorder-above']);
  assert.deepEqual(dropKinds(items, below, 'c'), ['reorder-below']);
  assert.deepEqual(droppedAt(items, above, 'reorder-above', 'new'), { t: 'before', other: 'f' });
  const to = droppedAt(items, below, 'reorder-below', 'new');
  assert.deepEqual(arranged(items, 'c', to), ['a', 'b', { ...folder, content: ['d'] }, 'c', 'e']);
  assert.deepEqual(arranged(items, 'a', to), ['b', folder, 'a', 'e']);
});

test('a drop on the middle makes a folder of two spaces, or fills one', () => {
  const together = { t: 'together', other: 'a', folder: 'new' };
  assert.deepEqual(droppedAt(items, 'a', 'make-child', 'new'), together);
  assert.deepEqual(droppedAt(items, 'f', 'make-child', 'new'), { t: 'into', folder: 'f' });
  assert.deepEqual(droppedAt(items, 'a', 'reorder-above', 'new'), { t: 'before', other: 'a' });
  assert.deepEqual(droppedAt(items, 'e', 'reorder-below', 'new'), { t: 'after', other: 'e' });
});

type Step = [id: string, direction: 'up' | 'down', to: ArrangedPlace | undefined];
const steps = (open: ReadonlySet<string>, all: Step[]) =>
  all.forEach(([id, direction, to]) =>
    assert.deepEqual(stepped(items, open, id, direction), to, `${id} ${direction}`)
  );

test('a step goes past a closed folder as a whole, and stops at the ends', () => {
  steps(none, [
    ['b', 'down', { t: 'after', other: 'f' }],
    ['e', 'up', { t: 'before', other: 'f' }],
    ['f', 'up', { t: 'before', other: 'b' }],
    ['f', 'down', { t: 'after', other: 'e' }],
    ['a', 'up', undefined],
    ['e', 'down', undefined],
    ['gone', 'up', undefined],
  ]);
});

test('a step goes into an open folder, through it and out again', () => {
  steps(opened, [
    ['b', 'down', { t: 'after', other: 'c' }],
    ['e', 'up', { t: 'before', other: 'd' }],
    ['c', 'down', { t: 'after', other: 'd' }],
    ['c', 'up', { t: 'before', other: 'b' }],
    ['d', 'down', { t: 'after', other: 'e' }],
  ]);
  let now = items;
  const passed = [];
  for (let at = stepped(now, opened, 'b', 'down'); at; at = stepped(now, opened, 'b', 'down')) {
    now = arranged(now, 'b', at);
    passed.push(now.map((item) => (typeof item === 'string' ? item : item.content.join('+'))));
  }
  assert.deepEqual(passed, [
    ['a', 'c+b+d', 'e'],
    ['a', 'c+d+b', 'e'],
    ['a', 'c+d', 'e', 'b'],
  ]);
});

test('the same items are the same, in the same order only', () => {
  assert.equal(sameItems(items, structuredClone(items)), true);
  assert.equal(sameItems(items, ['b', 'a', folder, 'e']), false);
});
