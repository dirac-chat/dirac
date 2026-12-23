import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import type { SpaceChild, SpaceNode } from '../../../backend/protocol.gen';
import {
  KeptListing,
  LISTING_FRESH_MS,
  ListedRoom,
  ListingIO,
  listedRoom,
  listingIsDue,
  readSpaceListing,
  spaceGroups,
} from './spaceTree';

/** What the stand-in does not do yet: these run, and count once it is replaced. */
const STAND_IN = { todo: true };

const child = (roomId: string, more: Partial<SpaceChild> = {}): SpaceChild => ({
  roomId,
  via: ['harbor.example'],
  suggested: false,
  ts: 1,
  ...more,
});

const groupsOf = (
  spaces: Record<string, SpaceChild[]>,
  root = '!top:harbor.example',
  known: string[] = []
) =>
  spaceGroups(
    root,
    new Map(
      Object.entries(spaces).map(([roomId, children]): [string, SpaceNode] => [
        roomId,
        { roomId, children },
      ])
    ),
    new Set(known)
  );

/** Each group as its space and its rooms, by the first part of their IDs. */
const short = (id: string) => id.slice(1).split(':')[0];
const drawn = (groups: ReturnType<typeof spaceGroups>) =>
  groups.map(
    ({ spaceId, rooms }) =>
      `${short(spaceId)}: ${rooms ? rooms.map((room) => short(room.roomId)).join(' ') : '?'}`
  );
const id = (name: string) => `!${name}:harbor.example`;

test('the page lists its own rooms first, then every space below it on one level', STAND_IN, () => {
  const groups = groupsOf({
    [id('top')]: [child(id('hall')), child(id('craft'), { ts: 2 })],
    [id('craft')]: [child(id('forge')), child(id('wood'), { ts: 3 })],
    [id('wood')]: [child(id('oak'))],
  });
  assert.deepEqual(drawn(groups), ['top: hall', 'craft: forge', 'wood: oak']);
  assert.equal(groups[0].link, undefined);
  assert.equal(groups[1].link?.parentId, id('top'));
  assert.equal(groups[2].link?.parentId, id('craft'));
  assert.equal(groups[2].rooms?.[0].parentId, id('wood'));
});

test(
  'rooms come by their order as code points, those without a valid one last, then by age',
  STAND_IN,
  () => {
    const [top] = groupsOf({
      [id('top')]: [
        child(id('late'), { ts: 30 }),
        child(id('early'), { ts: 10 }),
        child(id('small'), { order: 'a', ts: 1 }),
        child(id('large'), { order: 'Z', ts: 9 }),
        child(id('tilde'), { order: '~' }),
        child(id('toolong'), { order: 'x'.repeat(51), ts: 20 }),
        child(id('umlaut'), { order: 'ä', ts: 5 }),
      ],
    });
    assert.deepEqual(
      top.rooms?.map((room) => short(room.roomId)),
      ['large', 'small', 'tilde', 'umlaut', 'early', 'toolong', 'late']
    );
  }
);

test(
  'rooms with the same order and age stand by their ID, however the backend sent them',
  STAND_IN,
  () => {
    const rooms = [child(id('c')), child(id('a')), child(id('b'))];
    const [one] = groupsOf({ [id('top')]: rooms });
    const [other] = groupsOf({ [id('top')]: [...rooms].reverse() });
    assert.deepEqual(
      one.rooms?.map((room) => short(room.roomId)),
      ['a', 'b', 'c']
    );
    assert.deepEqual(other, one);
  }
);

test('the groups follow the same order, whatever level they are on', STAND_IN, () => {
  const groups = groupsOf({
    [id('top')]: [child(id('zinc'), { order: 'z' }), child(id('old'), { ts: 1 })],
    [id('zinc')]: [child(id('alum'), { order: 'a' })],
    [id('old')]: [],
    [id('alum')]: [],
  });
  assert.deepEqual(drawn(groups), ['top: ', 'alum: ', 'zinc: ', 'old: ']);
});

test('a space in several places stands once, a room in each of them', STAND_IN, () => {
  const groups = groupsOf({
    [id('top')]: [child(id('left')), child(id('right'), { ts: 2 })],
    [id('left')]: [child(id('shared')), child(id('both'))],
    [id('right')]: [child(id('shared')), child(id('both'))],
    [id('shared')]: [],
  });
  assert.deepEqual(drawn(groups), ['top: ', 'left: both', 'shared: ', 'right: both']);
  assert.equal(groups[2].link?.parentId, id('left'));
});

test('a space found on two levels keeps the link nearer to the top', () => {
  const groups = groupsOf({
    [id('top')]: [child(id('first')), child(id('twice'), { ts: 9, suggested: true })],
    [id('first')]: [child(id('twice'))],
    [id('twice')]: [],
  });
  const twice = groups.filter((group) => group.spaceId === id('twice'));
  assert.equal(twice.length, 1);
  assert.equal(twice[0].link?.parentId, id('top'));
  assert.equal(twice[0].link?.suggested, true);
});

test('spaces that list each other or themselves do not go round', STAND_IN, () => {
  const groups = groupsOf({
    [id('top')]: [child(id('top')), child(id('wing'))],
    [id('wing')]: [child(id('top')), child(id('wing')), child(id('hall'))],
  });
  assert.deepEqual(drawn(groups), ['top: ', 'wing: hall']);
});

test('a space the account is not in is a group of its own once it is known to be a space', () => {
  const spaces = { [id('top')]: [child(id('hall')), child(id('annex'), { ts: 2 })] };
  assert.deepEqual(drawn(groupsOf(spaces)), ['top: hall annex']);
  assert.deepEqual(drawn(groupsOf(spaces, id('top'), [id('annex')])), ['top: hall', 'annex: ?']);
});

test('a child without a room ID or a server to reach it through is left out', STAND_IN, () => {
  const [top] = groupsOf({
    [id('top')]: [
      child('#alias:harbor.example'),
      child(''),
      child(id('nowhere'), { via: [] }),
      child(id('badly'), { via: ['not a server', 'harbor.example/x'] }),
      child(id('partly'), { via: ['not a server', 'sky.example:8448'] }),
      child('!withoutserver'),
    ],
  });
  assert.deepEqual(
    top.rooms?.map(({ roomId, via }) => ({ roomId, via })),
    [
      { roomId: '!partly:harbor.example', via: ['sky.example:8448'] },
      { roomId: '!withoutserver', via: ['harbor.example'] },
    ]
  );
});

test('a page of a space that is not known has one group and nothing in it', () => {
  assert.deepEqual(groupsOf({}), [{ spaceId: id('top'), rooms: undefined }]);
});

test('2,000 rooms in 40 spaces are arranged in no time', STAND_IN, () => {
  const spaces: Record<string, SpaceChild[]> = { [id('top')]: [] };
  Array.from({ length: 40 }, (_, space) => {
    spaces[id('top')].push(child(id(`s${space}`), { ts: space }));
    spaces[id(`s${space}`)] = Array.from({ length: 50 }, (__, room) =>
      child(id(`r${space}-${room}`), { ts: 50 - room })
    );
    return space;
  });
  const started = performance.now();
  const groups = groupsOf(spaces);
  assert.ok(performance.now() - started < 200);
  assert.equal(groups.length, 41);
  assert.equal(groups[1].rooms?.[0].roomId, id('r0-49'));
});

test(
  'an entry of the answer is taken field by field, and wrong fields are left out',
  STAND_IN,
  () => {
    assert.deepEqual(
      listedRoom({
        room_id: id('hall'),
        name: 'Hall',
        topic: 'Talk',
        avatar_url: 'mxc://harbor.example/hall',
        canonical_alias: '#hall:harbor.example',
        num_joined_members: 12,
        join_rule: 'restricted',
        room_type: 'org.matrix.msc3417.call',
        something: 'else',
      }),
      {
        roomId: id('hall'),
        isSpace: false,
        roomType: 'org.matrix.msc3417.call',
        name: 'Hall',
        topic: 'Talk',
        avatarUrl: 'mxc://harbor.example/hall',
        alias: '#hall:harbor.example',
        joinedCount: 12,
        joinRule: 'restricted',
      }
    );
    const plain = listedRoom({
      room_id: id('odd'),
      name: 7,
      topic: { text: 'x' },
      avatar_url: null,
      num_joined_members: '12',
      join_rule: ['public'],
      room_type: 'm.space',
    });
    assert.deepEqual(JSON.parse(JSON.stringify(plain)), { roomId: id('odd'), isSpace: true });
    [undefined, null, 'text', 5, [], {}, { room_id: 3 }, { room_id: '#a:b.example' }].forEach(
      (entry) => assert.equal(listedRoom(entry), undefined)
    );
  }
);

const refusal = (errcode: string, status: number, retryAfterMs?: number) =>
  new BackendError({
    code: 'matrix',
    message: errcode,
    matrix: { errcode, status, retryAfterMs },
  });
const offline = () => new BackendError({ code: 'network', message: 'no connection' });

const top = encodeURIComponent(id('top'));
const STABLE = `/_matrix/client/v1/rooms/${top}/hierarchy`;
const UNSTABLE = `/_matrix/client/unstable/org.matrix.msc2946/rooms/${top}/hierarchy`;

/** Reads the listing of `!top` against answers given one after the other. */
const reading = (answers: Array<unknown>, stopAt = Infinity) => {
  const controller = new AbortController();
  const asked: Array<{ path: string; from?: string }> = [];
  const waits: number[] = [];
  const pages: string[][] = [];
  const problems: string[] = [];
  const io: ListingIO = {
    request: async ({ method, path, query }) => {
      assert.equal(method, 'GET');
      const { from, ...others } = Object.fromEntries(query);
      assert.deepEqual(others, { limit: '100', max_depth: '1', suggested_only: 'false' });
      asked.push(from === undefined ? { path } : { path, from });
      if (asked.length >= stopAt) controller.abort();
      const answer = answers[asked.length - 1];
      if (answer === undefined) throw new Error('asked too often');
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer() : answer;
    },
    wait: async (ms, signal) => {
      signal.throwIfAborted();
      waits.push(ms);
    },
  };
  const names = (rooms: ReadonlyMap<string, ListedRoom>) => [...rooms.keys()].map(short);
  return {
    asked,
    waits,
    pages,
    problems,
    done: readSpaceListing(
      io,
      id('top'),
      {
        page: (rooms) => pages.push(names(rooms)),
        problem: (error) => problems.push((error as Error).message),
      },
      controller.signal
    ).then(names),
  };
};
const page = (rooms: string[], next?: string) => ({
  rooms: rooms.map((name) => ({ room_id: id(name) })),
  ...(next ? { next_batch: next } : {}),
});

test(
  'a listing is read page by page, without the space itself and each room once',
  STAND_IN,
  async () => {
    const read = reading([
      page(['top', 'a', 'b'], 'two'),
      page(['b', 'c'], 'three'),
      { rooms: [null, { room_id: 4 }, { room_id: id('d') }] },
    ]);
    assert.deepEqual(await read.done, ['a', 'b', 'c', 'd']);
    assert.deepEqual(read.asked, [
      { path: STABLE },
      { path: STABLE, from: 'two' },
      { path: STABLE, from: 'three' },
    ]);
    assert.deepEqual(read.pages, [
      ['a', 'b'],
      ['a', 'b', 'c'],
      ['a', 'b', 'c', 'd'],
    ]);
    assert.deepEqual(read.waits, []);
  }
);

test('a page handed out is not changed by the pages after it', STAND_IN, async () => {
  const handed: Array<ReadonlyMap<string, ListedRoom>> = [];
  const answers = [page(['a'], 'two'), page(['b'])];
  await readSpaceListing(
    { request: async () => answers.shift(), wait: async () => undefined },
    id('top'),
    { page: (rooms) => handed.push(rooms), problem: () => undefined },
    new AbortController().signal
  );
  assert.deepEqual(
    handed.map((rooms) => rooms.size),
    [1, 2]
  );
});

test('it stops after 50 pages', STAND_IN, async () => {
  const read = reading(
    Array.from({ length: 60 }, (_, index) => page([`r${index}`], `p${index + 1}`))
  );
  assert.equal((await read.done).length, 50);
  assert.equal(read.asked.length, 50);
});

test(
  'a homeserver without the endpoint is asked at the older one, and stays with it',
  STAND_IN,
  async () => {
    const read = reading([refusal('M_UNRECOGNIZED', 404), page(['a'], 'two'), page(['b'])]);
    assert.deepEqual(await read.done, ['a', 'b']);
    assert.deepEqual(read.asked, [
      { path: STABLE },
      { path: UNSTABLE },
      { path: UNSTABLE, from: 'two' },
    ]);
    assert.deepEqual(read.problems, []);
  }
);

test('a homeserver that knows neither ends it', STAND_IN, async () => {
  const read = reading([refusal('M_UNRECOGNIZED', 404), refusal('M_UNRECOGNIZED', 404)]);
  await assert.rejects(read.done, /M_UNRECOGNIZED/);
  assert.equal(read.asked.length, 2);
});

test('a refusal is final', async () => {
  const read = reading([refusal('M_FORBIDDEN', 403)]);
  await assert.rejects(read.done, /M_FORBIDDEN/);
  assert.equal(read.asked.length, 1);
});

test('a page that failed is asked for again, and only that one', STAND_IN, async () => {
  const read = reading([
    page(['a'], 'two'),
    offline(),
    refusal('M_UNKNOWN', 502),
    offline(),
    page(['b']),
  ]);
  assert.deepEqual(await read.done, ['a', 'b']);
  assert.deepEqual(
    read.asked.map(({ from }) => from),
    [undefined, 'two', 'two', 'two', 'two']
  );
  assert.deepEqual(read.waits, [1000, 2000, 4000]);
  assert.deepEqual(read.problems, ['M_UNKNOWN', 'no connection'], 'said from the second on');
});

test(
  'failures are counted anew after an answer, and no wait is longer than a minute',
  STAND_IN,
  async () => {
    const read = reading([
      offline(),
      page(['a'], 'two'),
      offline(),
      page(['b'], 'three'),
      ...Array.from({ length: 8 }, offline),
      page(['c']),
    ]);
    await read.done;
    assert.deepEqual(read.waits.slice(0, 3), [1000, 1000, 1000]);
    assert.equal(Math.max(...read.waits), 60_000);
    assert.equal(read.problems.length, 7);
  }
);

test(
  'a rate limit is waited for as long as the homeserver asks, and is no failure',
  STAND_IN,
  async () => {
    const read = reading([
      refusal('M_LIMIT_EXCEEDED', 429, 7000),
      refusal('M_LIMIT_EXCEEDED', 429, 90_000),
      page(['a']),
    ]);
    assert.deepEqual(await read.done, ['a']);
    assert.deepEqual(read.waits, [7000, 90_000]);
    assert.deepEqual(read.problems, []);
  }
);

test('given up, it asks for nothing more and says nothing', STAND_IN, async () => {
  const between = reading([page(['a'], 'two'), page(['b'])], 1);
  await assert.rejects(between.done);
  assert.equal(between.asked.length, 1);
  assert.deepEqual(between.pages, []);
  const failing = reading([offline(), offline(), offline()], 2);
  await assert.rejects(failing.done);
  assert.equal(failing.asked.length, 2);
  assert.deepEqual(failing.problems, []);
});

test('an answer of another shape is a failure, not an empty space', STAND_IN, async () => {
  const read = reading([null, 'text', { rooms: 'none' }, page(['a'])]);
  assert.deepEqual(await read.done, ['a']);
  assert.equal(read.asked.length, 4);
});

const kept = (more: Partial<KeptListing> = {}): KeptListing => ({
  rooms: new Map([[id('seen'), { roomId: id('seen'), isSpace: false }]]),
  at: 1_000_000,
  asked: new Set([id('seen'), id('hidden')]),
  ...more,
});

test('a space is asked again when opened after five minutes, not while it stays open', () => {
  const soon = { now: 1_000_000 + LISTING_FRESH_MS - 1, notJoined: [id('seen')] };
  const late = { now: 1_000_000 + LISTING_FRESH_MS + 1, notJoined: [id('seen')] };
  assert.equal(listingIsDue(undefined, { ...soon, opened: false }), true);
  assert.equal(listingIsDue(kept(), { ...soon, opened: true }), false);
  assert.equal(listingIsDue(kept(), { ...late, opened: true }), true);
  assert.equal(listingIsDue(kept(), { ...late, opened: false }), false);
});

test(
  'a room listed since is asked for at once; one that cannot be seen is not asked for again',
  STAND_IN,
  () => {
    const now = { now: 1_000_001, opened: false };
    assert.equal(listingIsDue(kept(), { ...now, notJoined: [id('seen'), id('new')] }), true);
    assert.equal(listingIsDue(kept(), { ...now, notJoined: [id('hidden')] }), false);
    assert.equal(listingIsDue(kept(), { ...now, notJoined: [] }), false);
  }
);
