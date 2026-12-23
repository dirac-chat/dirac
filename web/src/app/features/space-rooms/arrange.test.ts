import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Move,
  arranged,
  between,
  isInPlace,
  isOrder,
  isShown,
  orderChanges,
  orderTexts,
  stepMove,
} from './arrange';
import type { SpaceGroup, SpaceLink } from './spaceTree';

const link = (
  roomId: string,
  order?: string,
  ts = 1,
  parentId = '!top:example.org'
): SpaceLink => ({
  roomId,
  parentId,
  via: ['example.org'],
  ...(order === undefined ? {} : { order }),
  suggested: false,
  ts,
});
const yes: (id: string) => boolean = () => true;

/** Sorts as the page does. */
const sorted = (links: readonly SpaceLink[]) =>
  [...links]
    .sort((a, b) => {
      if (a.order !== b.order) {
        if (a.order === undefined) return 1;
        if (b.order === undefined) return -1;
        return a.order < b.order ? -1 : 1;
      }
      return a.ts - b.ts || (a.roomId < b.roomId ? -1 : 1);
    })
    .map((one) => one.roomId);

const applied = (links: readonly SpaceLink[], moved: number) => {
  const changes = orderChanges(links, moved);
  assert.ok(changes);
  const next = links.map((one) => {
    const change = changes.find(({ roomId }) => roomId === one.roomId);
    return change ? { ...one, order: change.order } : one;
  });
  changes.forEach(({ order }) => assert.ok(order === undefined || isOrder(order)));
  return { changes, next };
};

test('a text fits between two others', () => {
  const pairs: [string | undefined, string | undefined][] = [
    [undefined, undefined],
    [undefined, 'a'],
    ['a', undefined],
    ['a', 'b'],
    ['a', 'c'],
    ['a', 'a '],
    ['a', 'a!'],
    ['az', 'b'],
    ['~', undefined],
    ['~~~', undefined],
    ['', ' !'],
    [' ', '!'],
    ['abc', 'abcd'],
  ];
  pairs.forEach(([low, high]) => {
    const text = between(low, high);
    if (low === 'a' && high === 'a ') {
      assert.equal(text, undefined);
      return;
    }
    assert.ok(isOrder(text), `${low} ${high}`);
    assert.ok(text > (low ?? '') && (high === undefined || text < high), `${low} ${text} ${high}`);
  });
});

test('nothing fits between equal, turned around or endless texts', () => {
  assert.equal(between('a', 'a'), undefined);
  assert.equal(between('b', 'a'), undefined);
  assert.equal(between('ab', 'a'), undefined);
  assert.equal(between(undefined, ''), undefined);
  assert.equal(between(undefined, ' '), undefined);
  assert.equal(between('~'.repeat(50), undefined), undefined);
});

test('many texts are in rising order and short', () => {
  const texts = orderTexts(undefined, undefined, 2000);
  assert.ok(texts);
  assert.equal(new Set(texts).size, 2000);
  assert.deepEqual([...texts].sort(), texts);
  assert.ok(texts.every((text) => text.length <= 4));
});

test('only the moved room is written when there is room', () => {
  const links = [link('!a', 'a'), link('!c', 'z'), link('!b', 'm'), link('!d')];
  const { changes, next } = applied(links, 1);
  assert.deepEqual(
    changes.map(({ roomId }) => roomId),
    ['!c']
  );
  assert.deepEqual(sorted(next), ['!a', '!c', '!b', '!d']);
});

test('rooms without an order before the place get one, those behind it stay', () => {
  const links = [
    link('!a', undefined, 1),
    link('!d', undefined, 4),
    link('!b', undefined, 2),
    link('!c', undefined, 3),
  ];
  const { changes, next } = applied(links, 1);
  assert.deepEqual(changes.map(({ roomId }) => roomId).sort(), ['!a', '!d']);
  assert.deepEqual(sorted(next), ['!a', '!d', '!b', '!c']);
});

test('a room moved to where its date puts it loses its order', () => {
  const links = [link('!a', undefined, 1), link('!b', undefined, 2), link('!c', 'x', 3)];
  const { changes, next } = applied(links, 2);
  assert.deepEqual(changes, [{ parentId: '!top:example.org', roomId: '!c', order: undefined }]);
  assert.deepEqual(sorted(next), ['!a', '!b', '!c']);
});

test('neighbors with the same order, or none between them, are numbered anew', () => {
  const same = [link('!a', 'a', 1), link('!x', 'q', 9), link('!b', 'a', 2), link('!c', 'b', 3)];
  assert.deepEqual(sorted(applied(same, 1).next), ['!a', '!x', '!b', '!c']);
  const tight = [link('!a', 'a'), link('!x', 'q'), link('!b', 'a '), link('!c', 'b')];
  assert.deepEqual(sorted(applied(tight, 1).next), ['!a', '!x', '!b', '!c']);
  const turned = [link('!a', 'b', 1), link('!x', 'q', 9), link('!b', 'a', 2)];
  assert.deepEqual(sorted(applied(turned, 1).next), ['!a', '!x', '!b']);
  const full = [link('!a', '~'.repeat(50)), link('!x', 'q')];
  assert.deepEqual(sorted(applied(full, 1).next), ['!a', '!x']);
});

test('an order no homeserver allows counts as none', () => {
  const links = [link('!a', 'ü', 1), link('!c', undefined, 3), link('!b', undefined, 2)];
  const { changes } = applied(links, 1);
  assert.ok(changes.some(({ roomId }) => roomId === '!a'));
});

test('any sequence of moves shows what was asked for', () => {
  let links = Array.from({ length: 12 }, (_, index) => link(`!${index}`, undefined, index));
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % below;
  };
  for (let step = 0; step < 2000; step += 1) {
    const from = random(links.length);
    const others = links.filter((_, index) => index !== from);
    const at = random(others.length + 1);
    const wanted = [...others.slice(0, at), links[from], ...others.slice(at)];
    links = applied(wanted, at).next;
    assert.deepEqual(
      sorted(links),
      wanted.map(({ roomId }) => roomId)
    );
  }
});

const TOP = '!top:example.org';
const SUB = '!sub:example.org';
const FAR = '!far:example.org';
const page = (): SpaceGroup[] => [
  { spaceId: TOP, rooms: [link('!a', 'a'), link('!b', 'b'), link('!c', 'c')] },
  { spaceId: SUB, link: link(SUB, 'a'), rooms: [link('!d', 'a', 1, SUB), link('!b', 'b', 1, SUB)] },
  { spaceId: FAR, link: link(FAR, 'b') },
];
const ids = (groups: SpaceGroup[] | undefined) =>
  groups?.map((group) => group.rooms?.map(({ roomId }) => roomId));
const move = (roomId: string, from: string, to: string, before?: string): Move => ({
  roomId,
  from,
  to,
  before,
  group: false,
});

test('a room moves within its group and into another', () => {
  assert.deepEqual(ids(arranged(page(), move('!a', TOP, TOP), yes)?.groups), [
    ['!b', '!c', '!a'],
    ['!d', '!b'],
    undefined,
  ]);
  const over = arranged(page(), move('!a', TOP, SUB, '!b'), yes);
  assert.deepEqual(ids(over?.groups), [['!b', '!c'], ['!d', '!a', '!b'], undefined]);
  assert.deepEqual(
    over?.changes.map(({ parentId, roomId }) => [parentId, roomId]),
    [[SUB, '!a']]
  );
});

test('a room that goes into another space always takes its order along', () => {
  const bare: SpaceGroup[] = [
    { spaceId: TOP, rooms: [link('!a', undefined, 5)] },
    { spaceId: SUB, link: link(SUB), rooms: [] },
  ];
  assert.deepEqual(arranged(bare, move('!a', TOP, SUB), yes)?.changes, [
    { parentId: SUB, roomId: '!a', order: undefined },
  ]);
});

test('a room both spaces list stands in the other only once', () => {
  const over = arranged(page(), move('!b', TOP, SUB, '!d'), yes);
  assert.deepEqual(ids(over?.groups), [['!a', '!c'], ['!b', '!d'], undefined]);
});

test('a group moves among the groups, never above the first', () => {
  const moved = arranged(
    page(),
    { roomId: FAR, from: TOP, to: TOP, before: SUB, group: true },
    yes
  );
  assert.deepEqual(
    moved?.groups.map(({ spaceId }) => spaceId),
    [TOP, FAR, SUB]
  );
  assert.equal(
    arranged(page(), { roomId: TOP, from: TOP, to: TOP, before: SUB, group: true }, yes),
    undefined
  );
});

test('nothing moves out of, or into, a space that may not be changed', () => {
  assert.equal(
    arranged(page(), move('!a', TOP, SUB), (id) => id !== SUB),
    undefined
  );
  assert.equal(
    arranged(page(), move('!a', TOP, SUB), (id) => id !== TOP),
    undefined
  );
  assert.equal(arranged(page(), move('!a', TOP, FAR), yes), undefined);
  assert.equal(arranged(page(), move('!a', TOP, TOP, '!gone'), yes), undefined);
  assert.equal(arranged(page(), move('!a', TOP, TOP, '!a'), yes), undefined);
});

test('a room already in its place is known as such', () => {
  assert.ok(isInPlace(page(), move('!a', TOP, TOP, '!b')));
  assert.ok(isInPlace(page(), move('!c', TOP, TOP)));
  assert.ok(!isInPlace(page(), move('!a', TOP, TOP, '!c')));
  assert.ok(!isInPlace(page(), move('!a', TOP, SUB, '!d')));
});

test('the arrows go past a neighbor and into the next group', () => {
  const rights = { may: yes, mayLeave: true };
  const step = (roomId: string, from: string, down: boolean, of = rights) =>
    stepMove(page(), { roomId, from, group: false }, down, of);
  assert.deepEqual(step('!a', TOP, true), move('!a', TOP, TOP, '!c'));
  assert.deepEqual(step('!b', TOP, true), move('!b', TOP, TOP, undefined));
  assert.deepEqual(step('!b', TOP, false), move('!b', TOP, TOP, '!a'));
  assert.equal(step('!a', TOP, false), undefined);
  assert.deepEqual(step('!c', TOP, true), move('!c', TOP, SUB, '!d'));
  assert.deepEqual(step('!d', SUB, false), move('!d', SUB, TOP, undefined));
  assert.equal(step('!b', SUB, true), undefined);
  assert.equal(step('!c', TOP, true, { may: yes, mayLeave: false }), undefined);
  assert.equal(step('!c', TOP, true, { may: (id) => id === TOP, mayLeave: true }), undefined);
  const group = { roomId: SUB, from: TOP, group: true };
  assert.equal(stepMove(page(), group, false, rights), undefined);
  assert.equal(stepMove(page(), group, true, rights)?.before, undefined);
  assert.equal(stepMove(page(), { ...group, roomId: FAR }, true, rights), undefined);
});

test('a finished move is known by what the rooms say then', () => {
  const asked = move('!a', TOP, SUB, '!b');
  const done = arranged(page(), asked, yes);
  assert.ok(done);
  assert.ok(!isShown(page(), asked, done.changes));
  assert.ok(isShown(done.groups, asked, done.changes));
  // Taken out of both meanwhile, it is not where it was put.
  const gone = done.groups.map((group) => ({
    ...group,
    rooms: group.rooms?.filter(({ roomId }) => roomId !== '!a'),
  }));
  assert.ok(!isShown(gone, asked, done.changes));
});
