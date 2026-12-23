import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Listing,
  countOf,
  countWords,
  listingRequest,
  matchesAsked,
  nameOfListed,
  readPage,
  withFirstPage,
  withNextPage,
} from './listing';
import { askedIn, exploreStartPath, placePath } from './place';
import { parseRoomAddress } from './roomAddress';
import { SummaryReader } from './roomSummary';
import { tidyServerName } from './serverNames';
import { networksIn, tabsOf } from './tabs';

const NONE = { term: '', kind: undefined };

test('the tabs stand in their order, each place once', () => {
  const tabs = tabsOf({
    own: 'harbor.example',
    configured: ['rooms.example', 'Harbor.example'],
    added: ['maple.example', 'rooms.example'],
    visited: ['sky.example', 'maple.example'],
    networks: [{ instance: 'irc', name: 'Some IRC' }],
    suggested: 'Suggested',
    open: { server: 'far.example' },
  });
  assert.deepEqual(
    tabs.map(({ name, own, removable }) => [name, own ?? false, removable ?? false]),
    [
      ['harbor.example', true, false],
      ['rooms.example', false, false],
      ['maple.example', false, true],
      ['sky.example', false, true],
      ['far.example', false, true],
      ['Some IRC', false, false],
      ['Suggested', false, false],
    ]
  );
});

test('a network that is open has a tab before the homeserver told of it', () => {
  const of = (networks: { instance: string; name: string }[]) =>
    tabsOf({
      own: 'harbor.example',
      configured: [],
      added: [],
      visited: [],
      networks,
      open: { server: 'harbor.example', instance: 'irc' },
    });
  const before = of([]);
  const after = of([{ instance: 'irc', name: 'Some IRC' }]);
  assert.deepEqual(
    before.map(({ name }) => name),
    ['harbor.example', 'irc']
  );
  assert.equal(before[1].id, after[1].id);
  assert.equal(after[1].name, 'Some IRC');
});

test('networks are read from an answer of any shape', () => {
  assert.deepEqual(networksIn(null), []);
  assert.deepEqual(networksIn({ irc: {}, xmpp: null, gitter: { instances: 'none' } }), []);
  assert.deepEqual(
    networksIn({
      irc: { instances: [{ desc: 'Some IRC', instance_id: 'a' }, { desc: 'No ID' }, null] },
      xmpp: { instances: [{ instance_id: 'b' }] },
    }),
    [
      { instance: 'a', name: 'Some IRC' },
      { instance: 'b', name: 'b' },
    ]
  );
});

test('a server is understood however it was typed', () => {
  const names: Array<[string, string | undefined]> = [
    ['  Maple.Example ', 'maple.example'],
    ['https://maple.example/rooms?x#y', 'maple.example'],
    ['maple.example:8448/', 'maple.example:8448'],
    ['@ada:maple.example', 'maple.example'],
    ['#room/with?signs:maple.example', 'maple.example'],
    ['!id:maple.example:8448', 'maple.example:8448'],
    ['#room', undefined],
    ['', undefined],
    ['not_a_name', undefined],
  ];
  names.forEach(([typed, server]) => assert.equal(tidyServerName(typed), server, typed));
});

test('an address or a link to a room is told from a search', () => {
  const id = `!${'a'.repeat(43)}`;
  const address = (text: string, via: string[] = []) => ({ address: text, via });
  const texts: Array<[string, ReturnType<typeof parseRoomAddress>]> = [
    [' #night-sky:harbor.example ', address('#night-sky:harbor.example')],
    ['!abc:harbor.example', address('!abc:harbor.example')],
    [id, address(id)],
    ['https://matrix.to/#/%23night-sky%3Aharbor.example', address('#night-sky:harbor.example')],
    [
      'https://matrix.to/#/!abc:harbor.example/$event?via=one.example&via=no%20name&via=one.example',
      address('!abc:harbor.example', ['one.example']),
    ],
    [`matrix.to/#/${id}?via=one.example`, address(id, ['one.example'])],
    ['https://matrix.to/#/@ada:harbor.example', undefined],
    ['https://matrix.to/#/%', undefined],
    ['#linux', undefined],
    ['!important', undefined],
    ['night sky', undefined],
  ];
  texts.forEach(([typed, room]) => assert.deepEqual(parseRoomAddress(typed), room, typed));
});

const page = (ids: number[], next?: string, total?: number) =>
  readPage({
    chunk: ids.map((id) => ({ room_id: `!${id}:harbor.example`, num_joined_members: 1 })),
    next_batch: next,
    total_room_count_estimate: total,
  });
const ids = (listing: Listing) =>
  listing.rooms.map(({ roomId }) => Number(/\d+/.exec(roomId ?? '')?.[0]));

test('further pages follow, and no room shows twice', () => {
  const first = withFirstPage(undefined, page([1, 2, 2, 3], 'a', 2));
  assert.deepEqual(ids(first), [1, 2, 3]);
  const second = withNextPage({ ...first, more: {} }, page([3, 4], 'b'), 'a');
  assert.deepEqual(ids(second), [1, 2, 3, 4]);
  assert.equal(second.next, 'b');
  assert.equal(second.more, undefined);
  assert.equal(countOf(second), 4, 'a guess below what is here does not count');
  const last = withNextPage(second, page([5]), 'b');
  assert.equal(last.next, undefined);
});

test('a first page read again keeps what further pages brought', () => {
  const both = withNextPage(withFirstPage(undefined, page([1, 2], 'a')), page([3, 4], 'b'), 'a');
  const again = withFirstPage(both, page([9, 1], 'other'));
  assert.deepEqual(ids(again), [9, 1, 2, 3, 4]);
  assert.equal(again.next, 'b');
  // Also while the second page is on its way.
  const waiting = { ...withFirstPage(undefined, page([1, 2], 'a')), more: {} };
  assert.equal(withFirstPage(waiting, page([1, 2], 'other')).next, 'a');
  // Alone, it is replaced.
  assert.deepEqual(ids(withFirstPage(withFirstPage(undefined, page([1, 2])), page([2]))), [2]);
});

test('a server that tells nothing new for ever is not asked for ever', () => {
  let listing = withFirstPage(undefined, page([1], '0'));
  assert.equal(withNextPage(listing, page([1], '0'), '0').next, undefined, 'the same page again');
  let asked = 0;
  while (listing.next !== undefined && asked < 100) {
    asked += 1;
    listing = withNextPage(listing, page([1], String(asked)), listing.next);
  }
  assert.equal(asked, 10);
});

test('an answer of any shape is a page', () => {
  assert.deepEqual(readPage(null), { rooms: [], next: undefined, total: undefined });
  const [room] = readPage({
    chunk: [
      null,
      {},
      { room_id: '!a:b.example', name: ' ', avatar_url: 'https://far.example/look.png' },
    ],
  }).rooms;
  assert.equal(room.name, undefined);
  assert.equal(room.picture, undefined, 'no picture from outside the homeservers');
});

test('a request says only what is asked for', () => {
  const place = { server: 'harbor.example' };
  const body = (...args: Parameters<typeof listingRequest>) => listingRequest(...args).body;
  assert.deepEqual(listingRequest(place, NONE), {
    method: 'POST',
    path: '/_matrix/client/v3/publicRooms',
    query: [['server', 'harbor.example']],
    body: { limit: 40 },
  });
  assert.deepEqual(body(place, { term: 'x', kind: 'rooms' }, 'n'), {
    limit: 40,
    since: 'n',
    filter: { generic_search_term: 'x', room_types: [null] },
  });
  assert.deepEqual(body({ ...place, instance: 'irc' }, { term: '', kind: 'spaces' }), {
    limit: 40,
    third_party_instance_id: 'irc',
    filter: { room_types: ['m.space'] },
  });
});

test('the number is said in words', () => {
  const room = { roomId: '!a:b.example', space: false };
  assert.equal(countWords(9, NONE, []), '9 rooms and spaces');
  assert.equal(countWords(1, NONE, [room]), '1 room');
  assert.equal(countWords(1, NONE, [{ ...room, space: true }]), '1 space');
  assert.equal(countWords(3, { term: 'x', kind: 'rooms' }, []), '3 found');
  assert.equal(countWords(2, { term: '', kind: 'spaces' }, []), '2 spaces');
  assert.equal(countWords(0, { term: '', kind: 'rooms' }, []), '0 rooms');
});

test('a room without a name goes by its address', () => {
  assert.equal(nameOfListed({ alias: '#lost:harbor.example', space: false }), '#lost');
  assert.equal(nameOfListed({ roomId: '!a:b.example', space: false }), '!a:b.example');
});

test('the suggestions are searched by name, topic and address', () => {
  const room = { name: 'Night Sky', topic: 'Stars', alias: '#dark:harbor.example', space: true };
  ['night', 'STARS', '#dark'].forEach((term) =>
    assert.equal(matchesAsked(room, { term, kind: undefined }), true, term)
  );
  assert.equal(matchesAsked(room, { term: 'boats', kind: undefined }), false);
  assert.equal(matchesAsked(room, { term: '', kind: 'rooms' }), false);
  assert.equal(matchesAsked({ roomId: '!a:b.example', space: false }, NONE), true);
});

test('the addresses of the page are read as they are written, old ones too', () => {
  const asked = (search: string) => askedIn(new URLSearchParams(search));
  assert.deepEqual(asked('term=x&type=m.space&limit=24&since=a'), { term: 'x', kind: 'spaces' });
  assert.deepEqual(asked('type=null'), { term: '', kind: 'rooms' });
  assert.deepEqual(asked(''), NONE);
  const place = { server: 'harbor.example', instance: 'irc' };
  assert.equal(
    placePath(place, { term: 'a b', kind: 'rooms' }),
    '/explore/harbor.example?term=a+b&type=null&instance=irc'
  );
  assert.equal(placePath({ suggested: true }, NONE), '/explore/featured/');
  const start = (openAsDefault: boolean) =>
    exploreStartPath({ featuredCommunities: { openAsDefault } }, '@mika:harbor.example');
  assert.equal(start(false), '/explore/harbor.example');
  assert.equal(start(true), '/explore/featured/');
});

test('many summaries find the way of an old homeserver once', async () => {
  const asked: string[] = [];
  const request = async ({ path }: { path: string }) => {
    asked.push(path);
    if (!path.endsWith('/summary')) {
      throw Object.assign(new Error('Unrecognized'), { errcode: 'M_UNRECOGNIZED' });
    }
    return { room_id: '!a:harbor.example', num_joined_members: 1 };
  };
  const reader = new SummaryReader();
  const all = Array.from({ length: 10 }, (_, at) =>
    reader.read(request, `#room${at}:harbor.example`, [])
  );
  assert.equal((await Promise.all(all)).length, 10);
  assert.equal(asked.length, 12);
});

test('a homeserver without summaries is asked for one only once', async () => {
  let asked = 0;
  const request = async () => {
    asked += 1;
    throw Object.assign(new Error('Unrecognized'), { errcode: 'M_UNRECOGNIZED' });
  };
  const reader = new SummaryReader();
  const all = Array.from({ length: 5 }, (_, at) =>
    reader.read(request, `#room${at}:b.example`, [])
  );
  const results = await Promise.allSettled(all);
  assert.ok(results.every(({ status }) => status === 'rejected'));
  assert.equal(asked, 3);
});
