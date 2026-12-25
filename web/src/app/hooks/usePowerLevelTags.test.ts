import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memberListItems } from '../features/room/memberList';
import { member } from '../../../tests/support/fixtures';
import { IPowerLevels, readPowerLevel } from './usePowerLevels';
import {
  getPowerLevelTag,
  getPowers,
  getUsedPowers,
  makePowerLevelTags,
} from './usePowerLevelTags';

const LEVELS = {
  users_default: 0,
  users: { '@a:example.org': 100 },
  events: { 'm.room.name': 50 },
};

test('the tags a room set come before the usual ones', () => {
  const icon = { key: 'mxc://example.org/crown', info: { w: 32 } };
  const tags = makePowerLevelTags(
    {
      100: { name: 'Captain', color: '#abcdef', icon, 'org.example.more': 1 },
      7: { name: 'Crew' },
    },
    LEVELS
  );
  assert.deepEqual(getPowers(tags), [100, 50, 7, 0]);
  assert.deepEqual([tags[100].name, tags[100].color, tags[100].icon], ['Captain', '#abcdef', icon]);
  assert.equal((tags[100] as Record<string, unknown>)['org.example.more'], 1, 'kept for a save');
  assert.equal(tags[50].name, 'Moderator');
  assert.equal(getPowerLevelTag(tags, 60).name, 'Moderator 60');
});

test('what is no tag is left out, and the usual one stands in', () => {
  const others = [null, 7, 'Captain', true, [], ['Captain'], {}, { name: null }, { name: ['a'] }];
  others.forEach((tag) => {
    const tags = makePowerLevelTags({ 100: tag, 0: tag, 3: tag }, LEVELS);
    assert.deepEqual(getPowers(tags), [100, 50, 0], JSON.stringify(tag));
    assert.deepEqual([tags[100].name, tags[0].name], ['Admin', 'Member']);
  });
  [undefined, null, 'tags', 7, [{ name: 'a' }]].forEach((content) =>
    assert.deepEqual(getPowers(makePowerLevelTags(content, LEVELS)), [100, 50, 0])
  );
});

test('a color or an icon of another kind is left out of its tag', () => {
  [null, 7, {}, [], ['#abcdef'], true].forEach((value) => {
    const tags = makePowerLevelTags(
      { 100: { name: 'Captain', color: value, icon: value } },
      LEVELS
    );
    assert.deepEqual(
      [tags[100].name, tags[100].color, tags[100].icon],
      ['Captain', undefined, undefined],
      JSON.stringify(value)
    );
  });
  const tags = makePowerLevelTags({ 100: { name: 'Captain', icon: { key: 7 } } }, LEVELS);
  assert.equal(tags[100].icon, undefined);
});

test('every level listed has its tag, whatever keys the content has', () => {
  const content = JSON.parse(
    `{"5x":{"name":"a"},"1.5":{"name":"b"},"007":{"name":"c"},"1e3":{"name":"d"},
      "":{"name":"e"},"__proto__":{"name":"f"},"99999999999999999999":{"name":"g"},
      "-1":{"name":"Quiet"}}`
  );
  const tags = makePowerLevelTags(content, { users_default: 1.5, users: { '@a:example.org': 20 } });
  const powers = getPowers(tags);
  assert.deepEqual(powers, [50, 20, 0, -1]);
  powers.forEach((power) => assert.equal(typeof tags[power].name, 'string'));
  assert.equal(Object.getPrototypeOf(tags), Object.prototype);
});

test('a level that is left out counts, and has its usual name', () => {
  const powerLevels = { users: { '@a:example.org': 100 } };
  const tags = makePowerLevelTags(undefined, powerLevels);
  assert.deepEqual(
    getPowers(tags).map((power) => [power, tags[power].name]),
    [
      [100, 'Admin'],
      [50, 'Moderator'],
      [0, 'Member'],
    ]
  );
  const named = makePowerLevelTags({ 0: { name: 'Crew' } }, powerLevels);
  assert.equal(named[0].name, 'Crew');
  const unusual = { ...powerLevels, users_default: null } as unknown as IPowerLevels;
  assert.equal(makePowerLevelTags(undefined, unusual)[0].name, 'Member');
  const written = {
    users_default: 10,
    events_default: 10,
    state_default: 60,
    invite: 10,
    redact: 60,
    kick: 60,
    ban: 60,
    notifications: { room: 60 },
  };
  assert.deepEqual(getPowers(makePowerLevelTags(undefined, written)), [60, 10]);
});

test('ordinary members stand in one group where the room names no level for them', () => {
  const powerLevels = { users: { '@a:example.org': 100 } };
  const tags = makePowerLevelTags(undefined, powerLevels);
  const items = memberListItems(
    ['a', 'b', 'c', 'd'].map((name) => {
      const userId = `@${name}:example.org`;
      return member({ userId, powerLevel: readPowerLevel.user(powerLevels, userId) });
    }),
    new Set(),
    (userId) => getPowerLevelTag(tags, readPowerLevel.user(powerLevels, userId))
  );
  assert.deepEqual(
    items.flatMap((item) => ('userId' in item ? [] : [[item.name, item.count]])),
    [
      ['Admin', 1],
      ['Member', 3],
    ]
  );
});

test('a level nothing uses now has the name it has where it is used', () => {
  const powerLevels = { users_default: 10, events_default: 10, invite: 10 };
  const tags = makePowerLevelTags({ 50: { name: 'Mate' } }, powerLevels);
  assert.deepEqual(
    [150, 100, 60, 50, 5, 0, -1].map((power) => getPowerLevelTag(tags, power).name),
    ['Manager', 'Admin', 'Moderator 60', 'Mate', 'Member 5', 'Member', 'Muted']
  );
});

test('a level that is written as text is in use', () => {
  const powerLevels = {
    users: { '@a:example.org': '100', '@b:example.org': 'king' },
    events: { 'm.room.topic': '70' },
    users_default: '5',
  } as unknown as IPowerLevels;
  assert.deepEqual(
    [...getUsedPowers(powerLevels)].sort((a, b) => b - a),
    [100, 70, 50, 5, 0]
  );
});

test('levels written as text are in use, and other text is none', () => {
  const levels = {
    users: { '@a:example.org': '90', '@b:example.org': 'king' },
    events: { 'm.room.name': ' 70 ' },
    kick: '+60',
    'org.example.note': '2031',
  } as unknown as IPowerLevels;
  assert.deepEqual(
    [...getUsedPowers(levels)].sort((a, b) => a - b),
    [0, 50, 60, 70, 90]
  );
});
