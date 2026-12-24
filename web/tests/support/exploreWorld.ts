// Invented servers with the rooms they list, for the harness page of Explore
// Rooms: the account's homeserver answers for all of them, as a real one does.
import type { RawRequestParams, RoomSummary } from '../../src/backend/protocol.gen';
import { roomSummary } from './fixtures';
import { KeyedFixture, MockBackend, ValueFixture, backendError, deferred } from './mockBackend';

export const ME = '@mika:harbor.example';
const OWN = 'harbor.example';

type Listed = {
  room_id: string;
  canonical_alias?: string;
  name?: string;
  topic?: string;
  avatar_url?: string;
  num_joined_members: number;
  join_rule?: string;
  room_type?: string;
};

const listed = (
  id: string,
  name: string | undefined,
  members: number,
  topic?: string,
  more: Partial<Listed> = {}
): Listed => ({
  room_id: `!${id}:${OWN}`,
  canonical_alias: `#${id}:${OWN}`,
  name,
  topic,
  num_joined_members: members,
  ...more,
});
const SPACE = { room_type: 'm.space' };

const NIGHT_SKY = listed(
  'night-sky',
  'Night Sky',
  212,
  'For everyone who stays up late for the right reasons. We meet every second Saturday on the ridge, share pictures, lend each other gear and help newcomers find their first planet.',
  { ...SPACE, avatar_url: 'mxc://harbor.example/nova' }
);
const HARBOR: Listed[] = [
  NIGHT_SKY,
  listed('book-swap', 'Book swap', 140, 'Leave one, take one.'),
  listed(
    'garden',
    'Garden neighbors',
    118,
    'Seeds, soil and harvests, shared over the fence.',
    SPACE
  ),
  listed(
    'bikes',
    'Bike kitchen',
    97,
    'Bring your bike, we have the tools. Open workshop every Wednesday from six, and a list of who has which spare part in the pinned messages.',
    { avatar_url: 'mxc://harbor.example/tomas' }
  ),
  listed('cooking', 'Cooking for many', 64, 'Big pots, small budgets.'),
  listed('choir', 'Harbor choir', 41, 'We sing on Mondays. Reading notes is optional.', {
    join_rule: 'knock',
  }),
  listed('chess', 'Chess in the park', 38, 'Every dry Sunday.'),
  listed('lost', undefined, 33),
  listed('linux', 'Linux help', 29, 'No question too small.', { canonical_alias: undefined }),
];
/** A server that only collects lists: many rooms, and some of them twice. */
const COLLECTED: Listed[] = Array.from({ length: 100 }, (_, at) =>
  listed(`c${at}`, `Collected ${at}`, 5000 - at, `Room number ${at} of the collection.`, {
    ...(at % 10 === 0 ? SPACE : {}),
    ...(at === 7 ? { canonical_alias: undefined } : {}),
  })
);
const MATRIX: Listed[] = [
  listed('linux-all', 'Linux', 24_300, 'Everything about Linux. Be specific, paste logs as files.'),
  listed('photo', 'Photography', 9_100, 'Pictures, cameras and honest feedback.', SPACE),
  listed('dinner', 'What is for dinner?', 5_200, 'Photos welcome, recipes required.'),
];
const IRC: Listed[] = [
  listed('irc-astronomy', '#astronomy', 312, 'Clear skies.'),
  listed('irc-linux', '#linux', 1_500, 'Support for every distribution.'),
];

export const CONFIG = {
  displayName: 'Dirac',
  featuredCommunities: {
    spaces: ['#night-sky:harbor.example', '#photo:harbor.example'],
    rooms: ['#linux-all:harbor.example', '#dinner:harbor.example', '#gone:harbor.example'],
    servers: ['rooms.example', 'matrix.example', OWN],
  },
};

export type ExploreWorldOptions = {
  /** The own server lists this many rooms. */
  few?: number;
  accounts?: number;
  /** Which of the summaries' addresses the homeserver knows: the last one, of three. */
  oldSummaries?: boolean;
};

const joined = (room: Listed): RoomSummary =>
  roomSummary({
    roomId: room.room_id,
    name: room.name ?? '',
    topic: room.topic,
    canonicalAlias: room.canonical_alias,
    avatarUrl: room.avatar_url,
    joinedCount: room.num_joined_members,
    isSpace: room.room_type === 'm.space',
  });

export class ExploreWorld {
  readonly backend: MockBackend;

  private readonly rooms: KeyedFixture<'rooms'>;

  private readonly lists: Record<string, Listed[]>;

  private readonly oldSummaries: boolean;

  /** Requests for lists wait until `release`. */
  hold = false;

  private held: Array<() => void> = [];

  /** What a server, or a join, fails with. */
  readonly failing: Record<string, string> = {};

  /** Further pages fail with this. */
  failingPages: string | undefined;

  /** The stream does not tell of a joined room yet. */
  holdJoined = false;

  private arriving: Listed[] = [];

  constructor({ few, accounts = 1, oldSummaries = false }: ExploreWorldOptions = {}) {
    this.oldSummaries = oldSummaries;
    this.lists = {
      [OWN]: few === undefined ? HARBOR : HARBOR.slice(1, 1 + few),
      'rooms.example': COLLECTED,
      'matrix.example': MATRIX,
      'maple.example': HARBOR.slice(3),
    };
    this.backend = new MockBackend({ account: ME, displayName: 'Mika Arai' });
    const { backend } = this;
    if (accounts > 1) {
      const all = backend.fixture('accounts', {}, null);
      const [own] = all?.all() ?? [];
      all?.upsert({
        ...own,
        account: '@mika:other.example',
        userId: '@mika:other.example',
        slot: 'slot-2',
        order: 1,
      });
    }
    this.rooms = backend.keyed('rooms', {}, [
      joined(NIGHT_SKY),
      joined(HARBOR[1]),
      ...Array.from({ length: 40 }, (_, at) =>
        roomSummary({ roomId: `!own${at}:${OWN}`, name: `Own room ${at}` })
      ),
    ]);
    backend.keyed('spaces', {}, []);
    backend.keyed('typingRooms', {}, []);
    backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
    backend.onStream('typing', () => new ValueFixture<'typing'>(backend, []));
    backend.onStream('replacedPeople', () => new ValueFixture<'replacedPeople'>(backend, []));
    backend.onStream('heldHistory', () => new ValueFixture<'heldHistory'>(backend, []));
    backend.onStream('presence', () => new KeyedFixture<'presence'>(backend, 'userId', []));
    backend.onStream('accountData', () => new ValueFixture<'accountData'>(backend, null));
    backend.onStream('threads', () => new KeyedFixture<'threads'>(backend, 'rootId', []));
    backend.onStream('members', () => new KeyedFixture<'members'>(backend, 'userId', []));
    backend.handle('call.transports', () => ({ transports: [], livekit: false }));
    backend.handle('room.warm', () => null);
    backend.handle('raw.request', (request) => this.request(request));
    backend.handle('room.join', async ({ idOrAlias }) => {
      const problem = this.failing[idOrAlias];
      if (problem) throw backendError('matrix', problem, { errcode: 'M_FORBIDDEN', status: 403 });
      const room = Object.values(this.lists)
        .flat()
        .find((one) => one.canonical_alias === idOrAlias || one.room_id === idOrAlias);
      if (!room)
        throw backendError('matrix', 'No such room', { errcode: 'M_NOT_FOUND', status: 404 });
      this.arriving.push(room);
      if (!this.holdJoined) this.arrive();
      return { roomId: room.room_id };
    });
  }

  /** The stream tells of the rooms joined meanwhile. */
  arrive() {
    this.rooms.upsert(...this.arriving.splice(0).map(joined));
  }

  release() {
    this.hold = false;
    this.held.splice(0).forEach((go) => go());
  }

  private async request({ method, path, query, body }: RawRequestParams) {
    if (path === '/_matrix/client/v3/thirdparty/protocols') {
      return { irc: { instances: [{ desc: 'Libera.Chat (IRC)', instance_id: 'irc-libera' }, {}] } };
    }
    if (method === 'POST' && path === '/_matrix/client/v3/publicRooms') {
      return this.list(new Map(query ?? []).get('server') ?? OWN, (body ?? {}) as ListBody);
    }
    const summary = /\/room_summary\/([^/]+)$|\/rooms\/([^/]+)\/summary$/.exec(path);
    if (summary && Boolean(summary[2]) === this.oldSummaries) {
      const address = decodeURIComponent(summary[1] ?? summary[2]);
      const room = Object.values(this.lists)
        .flat()
        .find((one) => one.canonical_alias === address || one.room_id === address);
      if (room) return room;
      throw backendError('matrix', 'Room not found', { errcode: 'M_NOT_FOUND', status: 404 });
    }
    if (path.includes('summary')) {
      throw backendError('matrix', 'Unrecognized request', {
        errcode: 'M_UNRECOGNIZED',
        status: 404,
      });
    }
    throw this.backend.unsupported(`${method} ${path}`);
  }

  private async list(server: string, asked: ListBody) {
    if (this.hold) {
      const { promise, resolve } = deferred<void>();
      this.held.push(() => resolve());
      await promise;
    }
    const { since, limit, filter, third_party_instance_id: instance } = asked;
    const problem = this.failing[server] ?? (since === undefined ? undefined : this.failingPages);
    if (problem) throw backendError('matrix', problem, { errcode: 'M_UNKNOWN', status: 502 });
    const term = filter?.generic_search_term?.toLowerCase() ?? '';
    const types = filter?.room_types;
    const rooms = (instance ? IRC : this.lists[server] ?? []).filter(
      (room) =>
        `${room.name} ${room.topic}`.toLowerCase().includes(term) &&
        (!types || types.includes(room.room_type ?? null))
    );
    const start = Number(since ?? 0);
    const end = start + limit;
    return {
      // Each further page begins with a room of the one before.
      chunk: rooms.slice(Math.max(0, start - 1), end),
      ...(end < rooms.length ? { next_batch: String(end) } : {}),
      total_room_count_estimate: rooms.length,
    };
  }
}

type ListBody = {
  limit: number;
  since?: string;
  third_party_instance_id?: string;
  filter?: { generic_search_term?: string; room_types?: Array<string | null> };
};
