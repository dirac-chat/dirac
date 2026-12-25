import assert from 'node:assert/strict';
import test from 'node:test';
import {
  added,
  chosenFrom,
  keepOrder,
  matching,
  peopleGroups,
  pickIn,
  placeOf,
  runsWith,
  siteGroups,
  toggled,
} from './pickOrder';

const one = (userId: string, name: string) => ({ userId, name });
const YOU = { ...one('@mika:a.example', 'Mika'), says: 'You' };
const ADA = one('@ada:a.example', 'Ada Brook');
const ADA2 = one('@ada_b:b.example', 'Ada Brook');
const JUN = one('@jun:a.example', 'Jun Park');
const ZOE = one('@zoe:a.example', 'Zoe Adams');
type People = Parameters<typeof peopleGroups>[0]['runs'][number]['people'];
const lately = (...people: People) => ({ lately: true, people });
const room = (...people: People) => ({ lately: false, people });
const names = (groups: ReturnType<typeof peopleGroups>) =>
  groups.map((group) => [group.heading, ...group.items.map((item) => item.userId.split(':')[0])]);

test('nothing typed: oneself, who was active lately, the rest of the room', () => {
  assert.deepEqual(
    names(
      peopleGroups({
        asked: '',
        you: YOU,
        runs: [lately(JUN, YOU, ADA), room(ADA, ADA2, YOU, ZOE)],
        roomName: 'General',
      })
    ),
    [
      [undefined, '@mika'],
      ['Recently active', '@jun', '@ada'],
      ['Also in General', '@ada_b', '@zoe'],
    ]
  );
});

test('nobody active lately: the room alone, without a heading', () => {
  assert.deepEqual(
    names(peopleGroups({ asked: ' ', runs: [room(ADA, ZOE)], roomName: 'General' })),
    [[undefined, '@ada', '@zoe']]
  );
});

test('the room shows first: its heading stays, and what comes later goes on below', () => {
  const shown = { asked: '', roomName: 'General', named: true };
  assert.deepEqual(names(peopleGroups({ ...shown, runs: [room(ADA, ZOE)] })), [
    ['In General', '@ada', '@zoe'],
  ]);
  assert.deepEqual(
    names(peopleGroups({ ...shown, runs: [room(ADA), lately(JUN), room(ZOE), lately(ADA2)] })),
    [
      ['In General', '@ada'],
      ['Recently active', '@jun'],
      ['Also in General', '@zoe'],
      ['Also active recently', '@ada_b'],
    ]
  );
});

test('what is in sight stays, and what is new goes below it', () => {
  const of = (...runs: [string, string][]) =>
    runs.map(([kind, ids]) => ({ lately: kind === 'lately', ids: ids.split(' ') }));
  const all = ['a', 'b', 'c', 'd'];
  // Opened with everything known.
  assert.deepEqual(runsWith([], ['x', 'b'], all, []), of(['lately', 'x b'], ['room', 'a c d']));
  // The room first: the two in sight stay, and who was active comes next.
  const first = runsWith([], [], all, []);
  assert.deepEqual(first, of(['room', 'a b c d']));
  assert.deepEqual(
    runsWith(first, ['x', 'b', 'c'], all, ['a', 'b']),
    of(['room', 'a b'], ['lately', 'x c'], ['room', 'd'])
  );
  // More of them, with the room in sight below the first, and out of sight.
  const known = of(['lately', 'x'], ['room', 'a b c d']);
  assert.deepEqual(
    runsWith(known, ['x', 'y'], all, ['x', 'a']),
    of(['lately', 'x'], ['room', 'a'], ['lately', 'y'], ['room', 'b c d'])
  );
  assert.deepEqual(
    runsWith(known, ['y', 'x'], all, ['x']),
    of(['lately', 'x y'], ['room', 'a b c d'])
  );
  // Who joins goes to the end, who leaves goes, and nobody else moves.
  assert.deepEqual(
    runsWith(known, ['x'], ['a', 'b', 'd', 'e'], ['x', 'a', 'b', 'c', 'd']),
    of(['lately', 'x'], ['room', 'a b d e'])
  );
});

test('a part of an answer adds to what was known', () => {
  const stamp = { revision: 1, session: 's' };
  const all = (...items: string[]) => ({
    items,
    people: items.map((userId) => ({ userId })),
    stamp,
  });
  const part = { ...all('b', 'c'), partial: true };
  assert.deepEqual(added(part, all('a', 'b')), { ...all('b', 'c', 'a'), partial: true });
  assert.deepEqual(added(part), part);
});

test('typed: names and IDs that begin with it first, lately before the others', () => {
  const people = { runs: [room(ADA2, ZOE), lately(JUN, ADA)], roomName: 'General' };
  assert.deepEqual(names(peopleGroups({ ...people, asked: 'ada' })), [
    [undefined, '@ada', '@ada_b', '@zoe'],
  ]);
  assert.deepEqual(names(peopleGroups({ ...people, asked: '@ada_' })), [[undefined, '@ada_b']]);
  assert.deepEqual(names(peopleGroups({ ...people, asked: 'nobody' })), []);
});

test('what the backend finds comes after what is known here, each person once', () => {
  assert.deepEqual(names(peopleGroups({ asked: 'a', runs: [lately(ADA)], more: [ADA, ADA2] })), [
    [undefined, '@ada', '@ada_b'],
  ]);
});

test('a whole user ID can be chosen, also of someone unknown', () => {
  assert.deepEqual(names(peopleGroups({ asked: '@sam:c.example', runs: [lately(ADA)] })), [
    ['This address', '@sam'],
  ]);
  assert.deepEqual(names(peopleGroups({ asked: ADA.userId, runs: [lately(ADA)] })), [
    [undefined, '@ada'],
  ]);
});

test('a list on screen keeps its order; what is new goes to the end', () => {
  assert.deepEqual(keepOrder(['b', 'a', 'x'], ['a', 'c', 'b']), ['b', 'a', 'c']);
  assert.deepEqual(keepOrder([], ['a', 'c']), ['a', 'c']);
});

test('a whole ID typed is below a known one that begins with it', () => {
  assert.deepEqual(names(peopleGroups({ asked: '@ada:a.ex', runs: [lately(ADA)] })), [
    [undefined, '@ada'],
    ['This address', '@ada'],
  ]);
});

test('sites: a whole one typed can be chosen, below those that begin with it', () => {
  assert.deepEqual(siteGroups('star.example', ['a.example']), [
    { heading: 'This address', items: ['star.example'] },
  ]);
  assert.deepEqual(siteGroups('a.ex', ['b.example', 'a.example']), [
    { items: ['a.example'] },
    { heading: 'This address', items: ['a.ex'] },
  ]);
  assert.deepEqual(siteGroups('b.example', ['ab.example']), [
    { heading: 'This address', items: ['b.example'] },
    { items: ['ab.example'] },
  ]);
  assert.deepEqual(siteGroups('', ['b.example', 'a.example']), [
    { items: ['b.example', 'a.example'] },
  ]);
});

test('a match at the start of a text comes before one inside it', () => {
  assert.deepEqual(
    matching(['Night Sky', 'Sky', '#sky-talk'], 'sky', (text) => [text]),
    ['Sky', '#sky-talk', 'Night Sky']
  );
});

test('choosing twice takes out again, and an empty choice is none', () => {
  assert.deepEqual(toggled(undefined, 'a'), ['a']);
  assert.deepEqual(toggled(['a', 'b'], 'a'), ['b']);
  assert.equal(toggled(['a'], 'a'), undefined);
});

test('beside a menu, level with the row, and never below the window', () => {
  const high = (innerHeight: number) => ({ innerWidth: 1400, innerHeight });
  const menu = { top: 50, left: 1100, width: 296, height: 600 };
  const row = (top: number) => ({ top, left: 1104, width: 288, height: 32 });
  assert.deepEqual(placeOf(row(200), high(900), menu), {
    anchor: { x: 1100, y: 200, width: 296, height: 32 },
    position: 'Left',
    maxHeight: 460,
  });
  assert.equal(placeOf(row(600), high(900), menu).anchor.y, 428);
  assert.equal(placeOf(row(300), high(480), menu).anchor.y, 50);
  assert.equal(placeOf(row(300), high(480), menu).maxHeight, 418);
});

test('from a chip: below, or above where there is more room', () => {
  const chip = (top: number, left = 400) => ({ top, left, width: 90, height: 24 });
  const high = (innerHeight: number) => ({ innerWidth: 1000, innerHeight });
  assert.equal(placeOf(chip(200), high(900)).position, 'Bottom');
  assert.equal(placeOf(chip(700), high(900)).position, 'Top');
  assert.equal(placeOf(chip(300), high(600)).maxHeight, 282);
  assert.equal(placeOf(chip(300), high(600)).anchor.x, 400);
  assert.equal(placeOf(chip(300, 900), high(600)).anchor.x, 668, 'never past the edge');
});

test('those chosen are on top when a box opens; ticking moves nothing', () => {
  assert.deepEqual(
    names(peopleGroups({ asked: '', top: [ZOE], you: YOU, runs: [lately(JUN, ZOE), room(ADA)] })),
    [
      [undefined, '@zoe', '@mika'],
      ['Recently active', '@jun'],
      [undefined, '@ada'],
    ]
  );
  const open = chosenFrom(['a']);
  const ticked = pickIn(open, 'b', false);
  assert.deepEqual(ticked, { chosen: ['a', 'b'], top: ['a'] });
  assert.deepEqual(pickIn(ticked, 'a', false), { chosen: ['b'], top: ['a'] });
});

test('one found by typing joins the top', () => {
  assert.deepEqual(pickIn(chosenFrom(['a']), 'c', true), { chosen: ['a', 'c'], top: ['a', 'c'] });
  assert.deepEqual(pickIn(chosenFrom(['a']), 'a', true), { chosen: [], top: ['a'] });
});
