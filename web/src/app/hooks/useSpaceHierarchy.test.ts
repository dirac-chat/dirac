import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomSummary, SpaceChild, SpaceNode } from '../../backend/protocol.gen';
import { BackendError } from '../../backend/client';
import { getSpaceHierarchy, requestHierarchyPage } from './useSpaceHierarchy';

const child = (roomId: string, ts: number, extra: Partial<SpaceChild> = {}): SpaceChild => ({
  roomId,
  via: ['example.org'],
  suggested: false,
  ts,
  ...extra,
});

const node = (roomId: string, children: SpaceChild[]): [string, SpaceNode] => [
  roomId,
  { roomId, children } as SpaceNode,
];

const joined = (roomId: string, isSpace = false) =>
  ({ roomId, isSpace, membership: 'joined' } as unknown as RoomSummary);

const describe = (
  spaces: Array<[string, SpaceNode]>,
  rooms: RoomSummary[],
  closed: string[] = [],
  spaceRooms: string[] = []
) => {
  const byId = new Map(rooms.map((room) => [room.roomId, room]));
  return getSpaceHierarchy(
    '!guild',
    new Map(spaces),
    new Set(spaceRooms),
    (roomId) => byId.get(roomId),
    (spaceId) => closed.includes(spaceId)
  ).map(({ space, rooms: items }) => [space.roomId, items?.map((item) => item.roomId)]);
};

test('a space lists its rooms, and the joined spaces below it list theirs', () => {
  const spaces = [
    node('!guild', [child('!hall', 1), child('!craft', 2)]),
    node('!craft', [child('!forge', 3)]),
  ];
  assert.deepEqual(
    describe(spaces, [joined('!guild', true), joined('!craft', true), joined('!hall')]),
    [
      ['!guild', ['!hall']],
      ['!craft', ['!forge']],
    ]
  );
});

test('children come by order, then oldest first', () => {
  const spaces = [
    node('!guild', [
      child('!late', 30),
      child('!second', 20, { order: 'b' }),
      child('!early', 10),
      child('!first', 40, { order: 'a' }),
    ]),
  ];
  assert.deepEqual(describe(spaces, [joined('!guild', true)]), [
    ['!guild', ['!first', '!second', '!early', '!late']],
  ]);
});

test('a space not joined, but known from its homeserver, is a category of its own', () => {
  const spaces = [node('!guild', [child('!hall', 1), child('!annex', 2)])];
  assert.deepEqual(describe(spaces, [joined('!guild', true)], [], ['!annex']), [
    ['!guild', ['!hall']],
    ['!annex', undefined],
  ]);
});

test('a collapsed category lists nothing', () => {
  const spaces = [node('!guild', [child('!hall', 1)])];
  assert.deepEqual(describe(spaces, [joined('!guild', true)], ['!guild']), [['!guild', undefined]]);
});

test('spaces that list each other do not go round in circles', () => {
  const spaces = [node('!guild', [child('!wing', 1)]), node('!wing', [child('!guild', 2)])];
  assert.deepEqual(describe(spaces, [joined('!guild', true), joined('!wing', true)]), [
    ['!guild', []],
    ['!wing', []],
  ]);
});

const refusal = (errcode: string, status: number) =>
  new BackendError({ code: 'matrix', message: errcode, matrix: { errcode, status } });

test('a homeserver without the stable hierarchy endpoint is asked at the MSC2946 one', async () => {
  const paths: string[] = [];
  const page = await requestHierarchyPage(
    async (_method, { path }) => {
      paths.push(path);
      if (path.startsWith('/_matrix/client/v1/')) throw refusal('M_UNRECOGNIZED', 404);
      return { rooms: [{ room_id: '!hall' }] };
    },
    '!guild',
    'next'
  );
  assert.deepEqual(page, { rooms: [{ room_id: '!hall' }] });
  assert.deepEqual(paths, [
    '/_matrix/client/v1/rooms/!guild/hierarchy',
    '/_matrix/client/unstable/org.matrix.msc2946/rooms/!guild/hierarchy',
  ]);
});

test('any other refusal of the hierarchy is not retried elsewhere', async () => {
  const paths: string[] = [];
  await assert.rejects(
    requestHierarchyPage(
      async (_method, { path }) => {
        paths.push(path);
        throw refusal('M_FORBIDDEN', 403);
      },
      '!guild',
      undefined
    ),
    /M_FORBIDDEN/
  );
  assert.equal(paths.length, 1);
});
