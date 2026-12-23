import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPowerLevelTag, getPowers, makePowerLevelTags } from './usePowerLevelTags';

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
  assert.deepEqual(powers, [20, -1]);
  powers.forEach((power) => assert.equal(typeof tags[power].name, 'string'));
  assert.equal(Object.getPrototypeOf(tags), Object.prototype);
});
