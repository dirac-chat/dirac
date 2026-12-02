import assert from 'node:assert/strict';
import test from 'node:test';
import { guessBestParent } from './bestParent';

type People = { creators: string[]; powerLevels: unknown };
const rooms: Record<string, People> = {
  '!dock': { creators: ['@ann:example.org'], powerLevels: { users: { '@bo:example.org': 50 } } },
  '!north': { creators: ['@cy:example.org'], powerLevels: { users: { '@cy:example.org': 100 } } },
  '!south': {
    creators: ['@cy:example.org'],
    powerLevels: { users: { '@ann:example.org': 100, '@bo:example.org': 50 } },
  },
  '!west': {
    creators: ['@ann:example.org'],
    powerLevels: { users_default: 50, users: { '@bo:example.org': 50 } },
  },
  '!east': { creators: ['@di:example.org'], powerLevels: {} },
};
const detailsOf = (roomId: string) => rooms[roomId] as never;

test('the space that shares the most prominent people with the room wins', () => {
  assert.equal(guessBestParent('!dock', ['!north', '!south'], detailsOf), '!south');
  assert.equal(guessBestParent('!dock', ['!south', '!north'], detailsOf), '!south');
});

test('a level no higher than the default does not count', () => {
  // West shares only its creator; South shares the creator and Bo.
  assert.equal(guessBestParent('!dock', ['!west', '!south'], detailsOf), '!south');
  assert.equal(guessBestParent('!dock', ['!north', '!west'], detailsOf), '!west');
});

test('a tie goes to the first space, and no one shared means no guess', () => {
  assert.equal(guessBestParent('!north', ['!east', '!west'], detailsOf), undefined);
  assert.equal(guessBestParent('!north', ['!north', '!south'], detailsOf), '!north');
});

test('a single space is the answer, known or not', () => {
  assert.equal(guessBestParent('!unknown', ['!far'], detailsOf), '!far');
  assert.equal(guessBestParent('!unknown', ['!north', '!south'], detailsOf), undefined);
});

test('a level written as a string counts as its number', () => {
  const legacy = (roomId: string) =>
    ((
      {
        '!dock': {
          creators: ['@ann:example.org'],
          powerLevels: { users: { '@bo:example.org': '50' } },
        },
        '!north': { creators: ['@cy:example.org'], powerLevels: {} },
        '!south': {
          creators: ['@cy:example.org'],
          powerLevels: { users: { '@bo:example.org': '100' } },
        },
      } as Record<string, unknown>
    )[roomId] as never);
  assert.equal(guessBestParent('!dock', ['!north', '!south'], legacy), '!south');
});
