import assert from 'node:assert/strict';
import test from 'node:test';
import { personOf } from './profilePerson';

test('a profile gives a name and a picture', () => {
  assert.deepEqual(personOf({ displayname: 'Ada Quill', avatar_url: 'mxc://a.example/1' }), {
    displayName: 'Ada Quill',
    avatarUrl: 'mxc://a.example/1',
  });
});

test('what is neither is left out', () => {
  const nothing = { displayName: undefined, avatarUrl: undefined };
  assert.deepEqual(personOf({ displayname: '', avatar_url: 'https://a.example/1.png' }), nothing);
  assert.deepEqual(personOf({ displayname: 7, avatar_url: null }), nothing);
  assert.deepEqual(personOf(undefined), nothing);
  assert.deepEqual(personOf(null), nothing);
});
