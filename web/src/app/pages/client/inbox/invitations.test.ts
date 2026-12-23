import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { fileInvites, SenderRooms } from './inviteFiling';
import { Filed, NOBODY, groupsOf, invitationsIn, keepGroups, saysBadWords } from './invitations';

const ADA = '@ada:example.org';
const KIT = '@kit:elsewhere.example';

const invited = (roomId: string, ts: number, fields: Partial<RoomSummary> = {}): RoomSummary =>
  ({
    roomId,
    name: roomId,
    membership: 'invited',
    inviter: { userId: ADA, displayName: 'Ada Quill' },
    latest: { ts },
    ...fields,
  } as RoomSummary);

test('only invitations are listed, the newest first', () => {
  const rooms = [
    invited('a', 1),
    invited('b', 3),
    { ...invited('c', 9), membership: 'joined' } as RoomSummary,
    invited('d', 2, { inviter: { userId: KIT } }),
    invited('e', 0, { inviter: undefined, latest: undefined }),
  ];
  assert.deepEqual(
    invitationsIn(rooms).map(({ roomId, senderId, sender }) => [roomId, senderId, sender]),
    [
      ['b', ADA, 'Ada Quill'],
      ['d', KIT, 'kit'],
      ['a', ADA, 'Ada Quill'],
      ['e', NOBODY, undefined],
    ]
  );
});

test('a bad word counts wherever the sender could write it', () => {
  const isBad = (words: string) => words.includes('bad');
  const says = (fields: Partial<RoomSummary>) =>
    saysBadWords(invitationsIn([invited('a', 1, fields)])[0], isBad);
  assert.equal(says({}), false);
  assert.equal(says({ name: 'a bad room' }), true);
  assert.equal(says({ topic: 'bad things' }), true);
  assert.equal(says({ inviteReason: 'too bad' }), true);
  assert.equal(says({ inviter: { userId: KIT, displayName: 'bad kit' } }), true);
  assert.equal(says({ inviter: { userId: '@bad:example.org' } }), true);
});

const strangers: SenderRooms = { shared: [], bannedIn: [] };
const friends: SenderRooms = { shared: ['!harbor:example.org'], bannedIn: [] };
const ids = (filed: ReturnType<typeof keepGroups>) =>
  Object.fromEntries(
    Object.entries(filed).map(([group, some]) => [group, some.map(({ roomId }) => roomId)])
  );

test('an invitation stays in the group it was first filed in', () => {
  const rooms = [
    invited('a', 3, { inviter: { userId: KIT } }),
    invited('b', 2, { inviter: { userId: KIT } }),
    invited('c', 1),
  ];
  const file = (some: RoomSummary[], senders: Record<string, SenderRooms>, before?: Filed) =>
    keepGroups(
      fileInvites(invitationsIn(some), new Map(Object.entries(senders)), () => false, NOBODY),
      before ?? new Map()
    );
  const first = file(rooms, { [KIT]: strangers });
  assert.deepEqual(ids(first), { known: [], unknown: ['a', 'b'], spam: [], pending: ['c'] });

  // One of Kit's was accepted: there is a room to share now, and a new
  // invitation of Kit's is from someone known, while the old one stays put.
  const before = groupsOf(first);
  const next = file(
    [invited('d', 4, { inviter: { userId: KIT } }), ...rooms.slice(1)],
    {
      [KIT]: friends,
      [ADA]: friends,
    },
    before
  );
  assert.deepEqual(ids(next), { known: ['d', 'c'], unknown: ['b'], spam: [], pending: [] });
  assert.deepEqual(Array.from(groupsOf(next).keys()), ['d', 'c', 'b']);
});
