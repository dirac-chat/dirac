import test from 'node:test';
import assert from 'node:assert/strict';
import { ignoredUserIds } from './useIgnoredUsers';

const read = (...ids: string[]) =>
  ignoredUserIds({ ignored_users: Object.fromEntries(ids.map((id) => [id, {}])) });

test('a user with a name only a hostile homeserver gives stays ignored', () => {
  const odd = [
    '@troll x:evil.example',
    '@:evil.example',
    '@troll\nx:evil.example',
    '@troll:x:evil.example',
    '@TROLL\u202e:evil.example',
  ];
  assert.deepEqual(read(...odd), odd);
});

test('entries that are no user IDs are left out, the others keep their order', () => {
  assert.deepEqual(
    read('@b:example.org', 'note', '', '@', '@nobody', '!room:example.org', 'x@c:d', '@a:e.org'),
    ['@b:example.org', '@a:e.org']
  );
});

test('a list that is missing or damaged ignores nobody', () => {
  const damaged = [undefined, null, 'a text', 7, ['@a:example.org'], {}];
  damaged.forEach((content) => {
    assert.deepEqual(ignoredUserIds(content), []);
    assert.deepEqual(ignoredUserIds({ ignored_users: content }), []);
  });
});
