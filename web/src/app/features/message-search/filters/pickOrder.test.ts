import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chosenFrom,
  keepOrder,
  matching,
  peopleGroups,
  pickIn,
  placeOf,
  siteGroups,
  toggled,
} from './pickOrder';

const one = (userId: string, name: string) => ({ userId, name });
const YOU = { ...one('@mika:a.example', 'Mika'), says: 'You' };
const ADA = one('@ada:a.example', 'Ada Brook');
const ADA2 = one('@ada_b:b.example', 'Ada Brook');
const JUN = one('@jun:a.example', 'Jun Park');
const ZOE = one('@zoe:a.example', 'Zoe Adams');
const names = (groups: ReturnType<typeof peopleGroups>) =>
  groups.map((group) => [group.heading, ...group.items.map((item) => item.userId.split(':')[0])]);

test('nothing typed: oneself, who was active lately, the rest of the room', () => {
  assert.deepEqual(
    names(
      peopleGroups({
        asked: '',
        you: YOU,
        lately: [JUN, YOU, ADA],
        room: [ADA, ADA2, YOU, ZOE],
        roomName: 'General',
      })
    ),
    [
      [undefined, '@mika'],
      ['Lately', '@jun', '@ada'],
      ['Also in General', '@ada_b', '@zoe'],
    ]
  );
});

test('nobody active lately: the room alone, without a heading', () => {
  assert.deepEqual(
    names(peopleGroups({ asked: ' ', lately: [], room: [ADA, ZOE], roomName: 'General' })),
    [[undefined, '@ada', '@zoe']]
  );
});

test('typed: names and IDs that begin with it first, lately before the others', () => {
  const people = { lately: [JUN, ADA], room: [ADA2, ZOE], roomName: 'General' };
  assert.deepEqual(names(peopleGroups({ ...people, asked: 'ada' })), [
    [undefined, '@ada', '@ada_b', '@zoe'],
  ]);
  assert.deepEqual(names(peopleGroups({ ...people, asked: '@ada_' })), [[undefined, '@ada_b']]);
  assert.deepEqual(names(peopleGroups({ ...people, asked: 'nobody' })), []);
});

test('what the backend finds comes after what is known here, each person once', () => {
  assert.deepEqual(
    names(peopleGroups({ asked: 'a', lately: [ADA], room: [], more: [ADA, ADA2] })),
    [[undefined, '@ada', '@ada_b']]
  );
});

test('a whole user ID can be chosen, also of someone unknown', () => {
  assert.deepEqual(names(peopleGroups({ asked: '@sam:c.example', lately: [ADA], room: [] })), [
    ['This address', '@sam'],
  ]);
  assert.deepEqual(names(peopleGroups({ asked: ADA.userId, lately: [ADA], room: [] })), [
    [undefined, '@ada'],
  ]);
});

test('a list on screen keeps its order; what is new goes to the end', () => {
  assert.deepEqual(keepOrder(['b', 'a', 'x'], ['a', 'c', 'b']), ['b', 'a', 'c']);
  assert.deepEqual(keepOrder([], ['a', 'c']), ['a', 'c']);
});

test('a whole ID typed is below a known one that begins with it', () => {
  assert.deepEqual(names(peopleGroups({ asked: '@ada:a.ex', lately: [ADA], room: [] })), [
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
    names(peopleGroups({ asked: '', top: [ZOE], you: YOU, lately: [JUN, ZOE], room: [ADA] })),
    [
      [undefined, '@zoe', '@mika'],
      ['Lately', '@jun'],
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
