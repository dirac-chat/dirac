import test from 'node:test';
import assert from 'node:assert/strict';
import { PackImageReader } from '../../plugins/custom-emoji';
import {
  BoardGroup,
  EMOJI_SIZE,
  drawnGroups,
  groupsInSight,
  itemKey,
  itemKeys,
  keptScroll,
  layoutOf,
} from './boardLayout';

/** A group of pictures by these names. */
const group = (id: string, names: string[], first?: boolean): BoardGroup => {
  const items = names.map((name) => new PackImageReader(name, `mxc://example.org/${name}`, {}));
  return { id, name: id, items, keys: itemKeys(items), first };
};
const numbered = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${name}${index}`);
const keyOf = (name: string) => itemKey(`mxc://example.org/${name}`, name);
/** Seven in a row. */
const layout = (...groups: BoardGroup[]) => layoutOf(groups, 356, EMOJI_SIZE);

test('every group stands under the one before it, as high as its rows', () => {
  const { places, perRow, height } = layout(group('a', numbered('a', 8)), group('b', []));
  assert.equal(perRow, 7);
  // 8 over it, 12 over its name of 24, 8 under that, two rows of 48, 12 at the end.
  assert.deepEqual(
    places.map(({ top, boxTop, itemsTop, rows, end }) => [top, boxTop, itemsTop, rows, end]),
    [
      [0, 8, 52, 2, 160],
      [160, 168, 212, 0, 224],
    ]
  );
  assert.equal(height, 224);
  // What a search found has nothing over it.
  assert.equal(layout(group('found', ['a'], true)).places[0].boxTop, 0);
  // However narrow, there is one in a row; and a row is full at a hair less than its width.
  assert.equal(layoutOf([group('a', ['a'])], 0, EMOJI_SIZE).perRow, 1);
  // Beside a row, 8 at each side are never an item's.
  assert.equal(layoutOf([group('a', ['a'])], 351.95, EMOJI_SIZE).perRow, 7);
  assert.equal(layoutOf([group('a', ['a'])], 351, EMOJI_SIZE).perRow, 6);
});

test('a name of several lines moves what is under it', () => {
  const groups = [group('long', ['one']), group('b', ['two'])];
  const plain = layoutOf(groups, 356, EMOJI_SIZE);
  const high = layoutOf(groups, 356, EMOJI_SIZE, new Map([['long', 56]]));
  assert.equal(high.places[0].boxTop, plain.places[0].boxTop);
  assert.equal(high.places[0].itemsTop - plain.places[0].itemsTop, 32);
  assert.equal(high.places[1].top - plain.places[1].top, 32);
  assert.equal(high.height - plain.height, 32);
});

test('the board stands at the first group that goes on below the upper edge', () => {
  const three = layout(
    group('a', numbered('a', 7)),
    group('b', numbered('b', 7)),
    group('c', numbered('c', 7))
  );
  // Each is 112 high.
  assert.deepEqual(groupsInSight(three, 0, 100), ['a']);
  assert.deepEqual(groupsInSight(three, 0, 120), ['a', 'b']);
  assert.deepEqual(groupsInSight(three, 111, 100), ['a', 'b']);
  assert.deepEqual(groupsInSight(three, 111.7, 100), ['b']);
  assert.deepEqual(groupsInSight(three, 111.7, 300), ['b', 'c']);
  assert.deepEqual(groupsInSight(three, 9000, 100), ['c']);
  assert.deepEqual(groupsInSight(layout(), 0, 100), []);
});

test('over what a search found the board stands at the group after it', () => {
  const found = layout(group('found', numbered('f', 70), true), group('a', numbered('a', 7)));
  assert.deepEqual(groupsInSight(found, 0, 200), ['a']);
  assert.deepEqual(groupsInSight(layout(group('found', ['f'], true)), 0, 200), []);
});

test('one item twice has two keys', () => {
  const { keys } = group('a', ['one', 'two', 'one', 'one']);
  assert.equal(new Set(keys).size, 4);
  assert.equal(keys[0], keyOf('one'));
});

test('only the rows near the part in sight are drawn', () => {
  const big = layout(group('a', numbered('a', 7000)), group('b', numbered('b', 7)));
  const [only, ...others] = drawnGroups(big, 20_000, 400);
  assert.deepEqual(others, []);
  assert.equal(only.items.length % 7, 0);
  assert.ok(only.items.length < 7 * 50, `${only.items.length} drawn`);
  // From above what is in sight to below it, in whole rows, without a gap.
  const { itemsTop } = only.place;
  const top = itemsTop + only.rowsBefore * EMOJI_SIZE;
  assert.ok(top <= 20_000 - 600 && top + (only.items.length / 7) * EMOJI_SIZE >= 20_400 + 600);
  const first = only.rowsBefore * 7;
  assert.deepEqual(
    only.items,
    only.items.map((_, index) => first + index)
  );
  // At the end both are near.
  const end = drawnGroups(big, big.height - 400, 400);
  assert.deepEqual(
    end.map(({ place }) => place.group.id),
    ['a', 'b']
  );
  assert.ok(end[0].items.includes(6999));
  assert.equal(end[1].items.length, 7);
});

test('what a search found is drawn whole', () => {
  const found = layout(group('found', numbered('f', 100), true), group('a', numbered('a', 7000)));
  const drawn = drawnGroups(found, 20_000, 400);
  assert.deepEqual(
    drawn.map(({ place, items }) => [place.group.id, items.length === 100]),
    [
      ['found', true],
      ['a', false],
    ]
  );
});

test('the item with the focus stays drawn wherever the board is scrolled to', () => {
  const both = layout(group('a', numbered('a', 700)), group('b', numbered('b', 7000)));
  const held = { group: 'a', key: keyOf('a3') };
  // Its group is far: nothing of it is drawn but the item and those the keys go to next.
  const [far, near] = drawnGroups(both, 30_000, 400, held);
  assert.deepEqual([far.place.group.id, far.items, far.apart], ['a', [2, 3, 4], [2, 3, 4]]);
  assert.deepEqual(near.apart, []);
  // In its group, further down: beside the rows there, in their order.
  const [within] = drawnGroups(both, 3000, 400, held);
  assert.deepEqual(
    [within.items.slice(0, 3), within.apart],
    [
      [2, 3, 4],
      [2, 3, 4],
    ]
  );
  assert.ok(within.items[3] > 7);
  // Among what is drawn it is an item like the others; one that is gone is none.
  assert.deepEqual(drawnGroups(both, 0, 400, held)[0].apart, []);
  assert.equal(drawnGroups(both, 30_000, 400, { ...held, key: 'gone' }).length, 1);
});

test('beside the first and the last item of a group are those of other groups', () => {
  const some = layout(
    group('a', numbered('a', 70)),
    group('none', []),
    group('b', ['b0']),
    group('c', numbered('c', 7000))
  );
  const apart = (of: string, name: string, scrolled = 30_000) =>
    drawnGroups(some, scrolled, 400, { group: of, key: keyOf(name) })
      .filter((drawn) => drawn.apart.length > 0)
      .map((drawn) => [drawn.place.group.id, drawn.apart]);
  assert.deepEqual(apart('a', 'a0'), [['a', [0, 1]]]);
  assert.deepEqual(apart('b', 'b0'), [
    ['a', [69]],
    ['b', [0]],
    ['c', [0]],
  ]);
  assert.deepEqual(apart('c', 'c0'), [
    ['b', [0]],
    ['c', [0, 1]],
  ]);
  // After the last of all there is none.
  assert.deepEqual(apart('c', 'c6999', 10_000), [['c', [6998, 6999]]]);
});

test('what is in sight stays where it is when the list changes', () => {
  const before = layout(group('a', numbered('a', 70)), group('b', numbered('b', 70)));
  const at = before.places[1].itemsTop + 3 * EMOJI_SIZE + 10;
  // Two rows more over it, and a group more.
  const more = layout(
    group('new', numbered('n', 3)),
    group('a', numbered('a', 84)),
    group('b', numbered('b', 70))
  );
  assert.equal(keptScroll(before, more, at) - at, 2 * EMOJI_SIZE + 112);
  // The first in sight is gone: the next one that is left stays.
  const gone = numbered('b', 70).filter((name) => name !== 'b21');
  const less = layout(group('a', numbered('a', 70)), group('b', gone));
  assert.equal(keptScroll(before, less, at), at);
  // Its whole group is gone: the next group that is left stays, else the list as it is.
  const three = layout(...before.places.map((place) => place.group), group('c', ['c']));
  const without = layout(three.places[0].group, three.places[2].group);
  const moved = three.places[2].itemsTop - without.places[1].itemsTop;
  assert.equal(keptScroll(three, without, at), at - moved);
  assert.equal(keptScroll(before, layout(before.places[0].group), at), at);
  // At its top it stays at its top.
  assert.equal(keptScroll(before, more, 0), 0);
});
