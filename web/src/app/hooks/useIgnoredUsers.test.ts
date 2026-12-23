import test from 'node:test';
import assert from 'node:assert/strict';
import { ignoredUserIds } from './useIgnoredUsers';

const read = (...ids: string[]) =>
  ignoredUserIds({ ignored_users: Object.fromEntries(ids.map((id) => [id, {}])) });

test('a user with an unusual name stays ignored', () => {
  const odd = [
    '@odd one:odd.example',
    '@:odd.example',
    '@odd\none:odd.example',
    '@odd:one:odd.example',
    '@ODD\u202e:odd.example',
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
