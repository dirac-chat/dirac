import test from 'node:test';
import assert from 'node:assert/strict';
import { fileInvites, withLastLooked, SenderRooms } from './inviteFiling';

type Invite = { roomId: string; senderId: string; spam?: boolean };
const isSpam = (invite: Invite) => invite.spam === true;
const ids = (invites: Invite[]) => invites.map((invite) => invite.roomId);

const friend: SenderRooms = { shared: ['!shared:example.org'], bannedIn: [] };
const stranger: SenderRooms = { shared: [], bannedIn: [] };

test('a new invite from a sender not looked up yet waits, and the filed ones stay', () => {
  const invites: Invite[] = [
    { roomId: '!a:example.org', senderId: '@friend:example.org' },
    { roomId: '!b:example.org', senderId: '@stranger:example.org' },
    { roomId: '!c:example.org', senderId: '@new:example.org' },
  ];
  const senders = new Map([
    ['@friend:example.org', friend],
    ['@stranger:example.org', stranger],
  ]);
  const filed = fileInvites(invites, senders, isSpam);
  assert.deepEqual(ids(filed.known), ['!a:example.org']);
  assert.deepEqual(ids(filed.unknown), ['!b:example.org']);
  assert.deepEqual(ids(filed.pending), ['!c:example.org']);
});

test('spam is known without a lookup, and an invite naming no sender is unknown', () => {
  const filed = fileInvites(
    [
      { roomId: '!s:example.org', senderId: '@new:example.org', spam: true },
      { roomId: '!u:example.org', senderId: 'Unknown' },
      {
        roomId: '!b:example.org',
        senderId: '@banned:example.org',
      },
    ],
    new Map([
      ['@banned:example.org', { shared: ['!x:example.org'], bannedIn: ['!y:example.org'] }],
    ]),
    isSpam
  );
  assert.deepEqual(ids(filed.spam), ['!s:example.org', '!b:example.org']);
  assert.deepEqual(ids(filed.unknown), ['!u:example.org']);
  assert.deepEqual(filed.pending, []);
});

test('a sender whose lookup has nothing for a moment keeps what it last said', () => {
  const last = new Map([['@friend:example.org', friend]]);
  const senders = withLastLooked(new Map(), last, ['@friend:example.org']);
  assert.equal(senders.get('@friend:example.org'), friend);
  // A sender no invite names any more is not kept.
  assert.equal(withLastLooked(new Map(), last, []).size, 0);
  // A new answer wins over the kept one.
  const now = withLastLooked(new Map([['@friend:example.org', stranger]]), last, [
    '@friend:example.org',
  ]);
  assert.equal(now.get('@friend:example.org'), stranger);
});
