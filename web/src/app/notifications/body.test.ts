import assert from 'node:assert/strict';
import test from 'node:test';
import type { Notification } from '../../backend/protocol.gen';
import { notificationBody, saysSender } from './body';

const said = (senderName?: string) =>
  ({ sender: '@ada:example.org', senderName, text: 'Boots on?' } as Notification);
const group = (name?: string) => notificationBody(said(name), false, true);

test('a notification says who wrote and what', () => {
  assert.equal(group('Ada Quill'), 'Ada Quill: Boots on?');
  assert.equal(notificationBody(said('Ada Quill'), true, true), 'Boots on?');
  assert.equal(
    notificationBody(said('Ada Quill'), true, false),
    'New inbox notification from Ada Quill'
  );
});

test('the name in it stays in its line and in its place', () => {
  assert.equal(group('Ada\r\n\n\tQuill\u2028\u0085'), 'Ada Quill: Boots on?');
  assert.equal(group('\u202eAda\u2066 Quill\u0007'), 'Ada Quill: Boots on?');
  assert.equal(
    notificationBody(said('Ada\nQuill'), true, false),
    'New inbox notification from Ada Quill'
  );
  // Names in other scripts, and emoji of several parts, stay as they are.
  ['עדה', 'می‌خواهم', 'Ada 👩‍👩‍👧'].forEach((name) => assert.equal(group(name), `${name}: Boots on?`));
});

test('a name of which nothing is seen gives way to the address', () => {
  [undefined, '', '  ', '\u200b\u2060', '\u3164\u2800', '\u202e\n'].forEach((name) =>
    assert.equal(group(name), 'ada: Boots on?')
  );
});

test('only the name of a chat of two says who wrote', () => {
  const chat = { isDirect: true, directTargets: ['@ada:example.org'], joinedCount: 2 };
  assert.equal(saysSender(chat), true);
  assert.equal(saysSender({ ...chat, joinedCount: 1 }), true);
  assert.equal(saysSender({ ...chat, joinedCount: 3 }), false);
  assert.equal(saysSender({ ...chat, directTargets: ['@ada:a', '@bo:b'] }), false);
  assert.equal(saysSender({ ...chat, isDirect: false }), false);
});
