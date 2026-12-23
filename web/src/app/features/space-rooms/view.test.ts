import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomSummary } from '../../../backend/protocol.gen';
import type { ListedRoom, SpaceGroup, SpaceLink, SpaceListing } from './spaceTree';
import { roomSummary } from '../../../../tests/support/fixtures';
import { accessWords, groupViews, notJoinedCount, roomCount, sameEntry, search } from './view';

const TOP = '!top:example.org';
const SUB = '!sub:example.org';
const FAR = '!far:example.org';

const link = (roomId: string, parentId = TOP): SpaceLink => ({
  roomId,
  parentId,
  via: ['example.org'],
  suggested: false,
  ts: 1,
});
const listed = (roomId: string, more: Partial<ListedRoom> = {}): [string, ListedRoom] => [
  roomId,
  { roomId, isSpace: false, name: roomId.slice(1), joinRule: 'public', joinedCount: 3, ...more },
];
const listing = (
  rooms: [string, ListedRoom][],
  more: Partial<SpaceListing> = {}
): SpaceListing => ({ rooms: new Map(rooms), complete: true, loading: false, ...more });

const joined = (roomId: string, more: Partial<RoomSummary> = {}): RoomSummary =>
  roomSummary({ roomId, name: roomId.slice(1), membership: 'joined', ...more });

const groups: SpaceGroup[] = [
  { spaceId: TOP, rooms: ['!in', '!open', '!closed', '!gone'].map((id) => link(id)) },
  { spaceId: SUB, link: link(SUB), rooms: [link('!in', SUB), link('!cafe', SUB)] },
  { spaceId: FAR, link: link(FAR) },
];
const RIGHTS = () => true;
const NONE = () => false;

const view = ({
  rooms = [joined(TOP, { isSpace: true }), joined(SUB, { isSpace: true }), joined('!in')],
  listings = new Map([
    [
      TOP,
      listing([
        listed('!open'),
        listed('!closed', { joinRule: 'invite' }),
        listed(SUB, { isSpace: true }),
        listed(FAR, { isSpace: true, topic: 'Beyond the hills' }),
      ]),
    ],
    [SUB, listing([listed('!cafe', { name: 'Café', topic: 'Cake and planets' })])],
  ]),
  unread = new Map(),
  may = RIGHTS,
}: {
  rooms?: RoomSummary[];
  listings?: Map<string, SpaceListing>;
  unread?: Map<string, { total: number; highlight: number; from: null }>;
  may?: (id: string) => boolean;
} = {}) =>
  groupViews(
    groups,
    { room: (id) => rooms.find(({ roomId }) => roomId === id), unread, listings },
    may
  );

const standings = (views: ReturnType<typeof view>) =>
  views.map(({ rooms }) => rooms.map(({ roomId, standing }) => `${roomId} ${standing}`));

test('each room says how the account stands to it', () => {
  assert.deepEqual(standings(view()), [
    ['!in joined', '!open open', '!closed closed', '!gone unseen'],
    ['!in joined', '!cafe open'],
    [],
  ]);
});

test('a room nobody can see shows only to those who can take it out', () => {
  assert.deepEqual(standings(view({ may: NONE }))[0], [
    '!in joined',
    '!open open',
    '!closed closed',
  ]);
  const names = view()[0].rooms.map(({ name }) => name);
  assert.equal(names[3], 'A room you cannot see');
  assert.ok(names.every((name) => !name.includes('!')));
});

test('a room open by asking alone is not offered to join; an invitation opens every room', () => {
  const listings = new Map([
    [
      TOP,
      listing([listed('!open', { joinRule: 'knock' }), listed('!closed', { joinRule: 'invite' })]),
    ],
  ]);
  const rooms = [joined('!closed', { membership: 'invited' })];
  assert.deepEqual(standings(view({ listings, rooms }))[0].slice(1, 3), [
    '!open closed',
    '!closed open',
  ]);
});

test('until the answer is here, only joined rooms show, and gray rows stand for the rest', () => {
  const waiting = listing([], { complete: false, loading: true });
  const [top] = view({ listings: new Map([[TOP, waiting]]) });
  assert.deepEqual(standings([top]), [['!in joined']]);
  assert.equal(top.waiting, 3);
  assert.equal(top.counted, false);
  assert.equal(view({ listings: new Map([[TOP, waiting]]) }).length, 2);
  const broken = { ...waiting, problem: new Error('no answer') };
  const [failed] = view({ listings: new Map([[TOP, broken]]) });
  assert.deepEqual(standings([failed]), [['!in joined']]);
  assert.equal(failed.waiting, 0);
  assert.ok(failed.problem);
});

test('a room listed since the last answer loads; it is not called one that cannot be seen', () => {
  const asked = listing([listed('!open')], { pending: new Set(['!closed']) });
  const [top] = view({ listings: new Map([[TOP, asked]]) });
  assert.deepEqual(standings([top]), [['!in joined', '!open open', '!gone unseen']]);
  assert.equal(top.waiting, 1);
  assert.equal(top.counted, true);
});

test('when asking again fails, a room not told of is not called unseen, unless it was before', () => {
  const failed = listing([listed('!open')], { problem: new Error('no answer') });
  const rooms = [joined('!in')];
  const show = (wasUnseen?: ({ roomId }: { roomId: string }) => boolean) =>
    groupViews(
      groups,
      {
        room: (id) => rooms.find(({ roomId }) => roomId === id),
        unread: new Map(),
        listings: new Map([[TOP, failed]]),
        wasUnseen,
      },
      RIGHTS
    );
  assert.deepEqual(standings(show())[0], ['!in joined', '!open open']);
  assert.deepEqual(standings(show(({ roomId }) => roomId === '!gone'))[0], [
    '!in joined',
    '!open open',
    '!gone unseen',
  ]);
});

test('a room moved to another group keeps what is known of it', () => {
  const [moved] = groupViews(
    [{ spaceId: SUB, rooms: [link('!open', SUB)] }],
    {
      room: () => undefined,
      unread: new Map(),
      listings: new Map([
        [SUB, listing([], { pending: new Set(['!open']) })],
        [TOP, listing([listed('!open', { name: 'Tea' })])],
      ]),
    },
    RIGHTS
  );
  assert.deepEqual([moved.rooms[0]?.name, moved.rooms[0]?.standing], ['Tea', 'open']);
});

test('a room left keeps its row, as the homeserver describes it now', () => {
  const rooms = [joined('!in', { membership: 'left', name: 'Old name' })];
  const listings = new Map([[TOP, listing([listed('!in', { name: 'New name' })])]]);
  const [first] = view({ rooms, listings })[0].rooms;
  assert.equal(first.standing, 'open');
  assert.equal(first.name, 'New name');
});

test('a room without a name never shows its internal address', () => {
  const listings = new Map([
    [
      TOP,
      listing([
        listed('!open', { name: undefined }),
        listed('!closed', { name: '', alias: '#tea:example.org' }),
      ]),
    ],
  ]);
  const [, open, closed] = view({ listings })[0].rooms;
  assert.equal(open.name, 'A room without a name');
  assert.equal(closed.name, '#tea:example.org');
});

test('counts of rooms not joined, each once and without those that cannot be seen', () => {
  assert.equal(notJoinedCount(view()), 4);
  assert.equal(roomCount(view()), 6);
});

test('searching finds names and topics, in any case and without accents', () => {
  const found = (query: string, notJoined = false) =>
    search(view(), { query, notJoined }).map(({ group, rooms }) => [
      group.spaceId,
      ...rooms.map(({ roomId }) => roomId),
    ]);
  assert.deepEqual(found(''), [
    [TOP, '!in', '!open', '!closed', '!gone'],
    [SUB, '!in', '!cafe'],
    [FAR],
  ]);
  assert.deepEqual(found('cafe'), [[SUB, '!cafe']]);
  assert.deepEqual(found('  PLANETS cake '), [[SUB, '!cafe']]);
  assert.deepEqual(found('hills'), [[FAR]]);
  assert.deepEqual(found('sub'), [[SUB, '!in', '!cafe']]);
  assert.deepEqual(found('nothing like it'), []);
  assert.deepEqual(found('', true), [[TOP, '!open', '!closed'], [SUB, '!cafe'], [FAR]]);
  assert.deepEqual(found('open', true), [[TOP, '!open']]);
});

test('unread and calls come from the account, for joined rooms only', () => {
  const unread = new Map([
    ['!in', { total: 2, highlight: 1, from: null }],
    ['!open', { total: 5, highlight: 0, from: null }],
  ]);
  const rooms = [
    joined('!in', {
      call: { participants: ['@a:example.org'], devices: 2, mine: false, members: [] },
    }),
  ];
  const [first, second] = view({ unread, rooms })[0].rooms;
  assert.deepEqual([first.unread, first.mentioned, first.talking], [2, true, 1]);
  assert.deepEqual([second.unread, second.mentioned, second.talking], [undefined, false, 0]);
});

test('who can join, in words', () => {
  assert.equal(accessWords('public'), 'Anyone can join');
  assert.equal(accessWords('invite'), 'By invitation only');
  assert.equal(accessWords('something new'), undefined);
  assert.equal(accessWords(undefined), undefined);
});

test('an entry is the same while everything it shows is', () => {
  const [a] = view()[0].rooms;
  const [b] = view()[0].rooms;
  assert.ok(a !== b && sameEntry(a, b));
  assert.ok(!sameEntry(a, { ...b, talking: 1 }));
});
