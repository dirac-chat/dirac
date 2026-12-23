import assert from 'node:assert/strict';
import test from 'node:test';
import { isOnServer } from './isOnServer';

test('a user is on the server their ID names in full', () => {
  assert.equal(isOnServer('@ann:example.org', 'example.org'), true);
  assert.equal(isOnServer('@ann:Example.org', 'example.ORG'), true);
  assert.equal(isOnServer('@ann:example.org:8448', 'example.org:8448'), true);
  assert.equal(isOnServer('@ann:[2001:db8::1]:8448', '[2001:db8::1]:8448'), true);
  assert.equal(isOnServer('@ann lee:example.org', 'example.org'), true);
});

test('a part of the name is another server', () => {
  assert.equal(isOnServer('@ann:example.org:8448', '8448'), false);
  assert.equal(isOnServer('@ann:example.org:8448', 'example.org'), false);
  assert.equal(isOnServer('@ann:example.org', 'org'), false);
  assert.equal(isOnServer('@ann:chat.example.org', 'example.org'), false);
  assert.equal(isOnServer('@ann:[2001:db8::1]', '1]'), false);
  assert.equal(isOnServer('ann', 'example.org'), false);
});
