import assert from 'node:assert/strict';
import test from 'node:test';
import { directChatPartner } from './directChat';

const member = (userId: string, membership: string, ts?: number) => ({
  state_key: userId,
  origin_server_ts: ts,
  content: { membership },
});

test('a direct chat is with the member who has been in the room longest', () => {
  const members = [
    member('@me:x', 'join', 1),
    member('@late:x', 'join', 30),
    member('@early:x', 'join', 20),
    member('@gone:x', 'leave', 5),
  ];
  assert.equal(directChatPartner(members, '@me:x'), '@early:x');
});

test('with nobody else joined, whoever else the room knew longest', () => {
  const members = [
    member('@me:x', 'join', 1),
    member('@b:x', 'leave', 9),
    member('@a:x', 'invite', 4),
  ];
  assert.equal(directChatPartner(members, '@me:x'), '@a:x');
});

test('a room with nobody else is a chat with the account itself', () => {
  assert.equal(directChatPartner([member('@me:x', 'join', 1)], '@me:x'), '@me:x');
  assert.equal(directChatPartner([], '@me:x'), '@me:x');
});
