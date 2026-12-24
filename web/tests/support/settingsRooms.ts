// The rooms and spaces of the invented accounts (`settingsWorld.ts`) as their
// homeserver keeps them: state, members, addresses, the directory. What a page
// writes shows in every stream of the room, as after a sync.
import type {
  JsonValue,
  Member,
  RoomDetails,
  RoomSummary,
  SpaceNode,
} from '../../src/backend/protocol.gen';
import { member, roomDetails } from './fixtures';
import { KeyedFixture, MockBackend, ValueFixture, backendError } from './mockBackend';

type Content = Record<string, JsonValue>;
export type RoomState = Record<string, Record<string, JsonValue>>;

export type InventedRoom = {
  summary: RoomSummary;
  state: RoomState;
  members: (Partial<Member> & Pick<Member, 'userId'>)[];
  /** The addresses the homeserver has for it. */
  local?: string[];
  listed?: boolean;
  /** The account's own data for the room, by type. */
  data?: Record<string, JsonValue>;
  /** The member list is not all here yet. */
  membersOnTheirWay?: boolean;
};

type Request = { method: string; path: string; body?: JsonValue };

const notFound = () =>
  backendError('matrix', 'Event not found.', { status: 404, errcode: 'M_NOT_FOUND' });

const contentOf = (value: JsonValue | undefined): Content =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Content) : {};

export class SettingsRooms {
  /** Whether the homeserver answers a read of a state event with nothing usable. */
  garbled = false;

  private readonly rooms = new Map<string, InventedRoom & { account: string }>();

  private readonly streams = new Map<string, KeyedFixture<'roomState'>[]>();

  private readonly details = new Map<string, ValueFixture<'room'>>();

  /** The types of state the page has to wait for, until `arriveState`. */
  private readonly late = new Set<string>();

  constructor(
    private readonly backend: MockBackend,
    invented: Record<string, InventedRoom[]>,
    own: string
  ) {
    Object.entries(invented).forEach(([account, rooms]) => {
      rooms.forEach((room) => {
        const { roomId } = room.summary;
        this.rooms.set(roomId, { ...room, account });
        this.details.set(
          roomId,
          backend.value('room', { roomId }, this.detailsOf(roomId), account)
        );
        backend.keyed(
          'members',
          { roomId },
          room.members.map((one) => this.memberOf(roomId, one)),
          account
        );
      });
      backend.keyed('spaces', {}, this.spacesOf(account), account);
    });
    backend.onStream('roomState', ({ roomId, type }, account = own) => {
      const key = `${account} ${roomId} ${type}`;
      const fixture = new KeyedFixture<'roomState'>(
        backend,
        'stateKey',
        Object.entries(this.rooms.get(roomId)?.state[type] ?? {}).map(([stateKey, content]) => ({
          stateKey,
          sender: account,
          content,
        }))
      );
      this.streams.set(key, [...(this.streams.get(key) ?? []), fixture]);
      if (this.late.has(type)) fixture.wait();
      return fixture;
    });
  }

  /** What the homeserver has of a room now. */
  state(roomId: string, type: string, stateKey = ''): JsonValue | undefined {
    return this.rooms.get(roomId)?.state[type]?.[stateKey];
  }

  /** The events of a room of one type, as the homeserver sends them. */
  events(roomId: string, type: string): JsonValue[] {
    return Object.entries(this.rooms.get(roomId)?.state[type] ?? {}).map(([stateKey, content]) => ({
      type,
      state_key: stateKey,
      event_id: `$${roomId}${stateKey}`,
      content,
    }));
  }

  aliases(roomId: string): string[] {
    return this.rooms.get(roomId)?.local ?? [];
  }

  list(roomId: string, listed: boolean) {
    const room = this.rooms.get(roomId);
    if (room) room.listed = listed;
  }

  isListed(roomId: string): boolean {
    return !!this.rooms.get(roomId)?.listed;
  }

  joinedBy(account: string): string[] {
    return [...this.rooms].filter(([, room]) => room.account === account).map(([id]) => id);
  }

  dataOf(roomId: string): Record<string, JsonValue> {
    return this.rooms.get(roomId)?.data ?? {};
  }

  /**
   * Sets a state event, as this page or somebody else does; `quietly` is
   * before the page hears of it.
   */
  set(roomId: string, type: string, content: JsonValue, stateKey = '', quietly = false) {
    const room = this.rooms.get(roomId);
    if (!room)
      throw backendError('matrix', 'Unknown room', { status: 404, errcode: 'M_NOT_FOUND' });
    room.state[type] = { ...room.state[type], [stateKey]: content };
    if (!quietly) this.tell(roomId, type);
  }

  /** Tells the page what a room has of a type. */
  tell(roomId: string, type: string) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const { account } = room;
    this.streams
      .get(`${account} ${roomId} ${type}`)
      ?.forEach((fixture) =>
        Object.entries(room.state[type] ?? {}).forEach(([stateKey, content]) =>
          fixture.upsert({ stateKey, sender: account, content })
        )
      );
    const read = (of: string, key: string): JsonValue | undefined =>
      contentOf(this.state(roomId, of))[key];
    const text = (of: string, key: string) => {
      const value = read(of, key);
      return typeof value === 'string' && value ? value : undefined;
    };
    room.summary = {
      ...room.summary,
      name: text('m.room.name', 'name') ?? room.summary.name,
      topic: text('m.room.topic', 'topic'),
      avatarUrl: text('m.room.avatar', 'url'),
      encrypted: this.state(roomId, 'm.room.encryption') !== undefined,
      joinRule: text('m.room.join_rules', 'join_rule'),
      tombstoned: this.state(roomId, 'm.room.tombstone') !== undefined,
      successor: text('m.room.tombstone', 'replacement_room'),
    };
    this.backend.fixture('rooms', {}, account)?.upsert(room.summary);
    this.details.get(roomId)?.set(this.detailsOf(roomId));
    const members = this.backend.fixture('members', { roomId }, account);
    room.members.forEach((one) => members?.upsert(this.memberOf(roomId, one)));
    this.backend.fixture('spaces', {}, account)?.reset(this.spacesOf(account));
  }

  /** The page waits for the state of this type that it asks for from now on. */
  delayState(type: string) {
    this.late.add(type);
  }

  arriveState(type: string) {
    this.late.delete(type);
    this.streams.forEach((fixtures, key) => {
      if (key.endsWith(` ${type}`)) fixtures.forEach((fixture) => fixture.resume());
    });
  }

  /** The rest of a member list arrives. */
  arrive(roomId: string, members: InventedRoom['members']) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    room.members = members;
    room.membersOnTheirWay = false;
    this.tell(roomId, 'm.room.member');
  }

  /** The account leaves a room, here or elsewhere. */
  leave(roomId: string) {
    const room = this.rooms.get(roomId);
    if (room) this.backend.fixture('rooms', {}, room.account)?.remove(roomId);
  }

  /** The member list is read again, and what is known of it stays. */
  pending(roomId: string) {
    const room = this.rooms.get(roomId);
    if (room) room.membersOnTheirWay = true;
    this.details.get(roomId)?.set(this.detailsOf(roomId));
  }

  add(account: string, room: InventedRoom) {
    const { roomId } = room.summary;
    this.rooms.set(roomId, { ...room, account });
    this.details.set(
      roomId,
      this.backend.value('room', { roomId }, this.detailsOf(roomId), account)
    );
    this.backend.keyed('members', { roomId }, [], account);
    this.backend.fixture('rooms', {}, account)?.upsert(room.summary);
  }

  /** Answers a request of the homeserver's own API about a room, if it is one. */
  request({ method, path, body }: Request, account: string): JsonValue | undefined {
    const [, encoded, rest = ''] =
      path.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/?(.*)$/) ?? [];
    if (encoded) return this.ofRoom(decodeURIComponent(encoded), method, rest, body);
    const [, listed] = path.match(/\/directory\/list\/room\/(.+)$/) ?? [];
    if (listed) {
      const room = this.rooms.get(decodeURIComponent(listed));
      if (!room) throw notFound();
      if (method === 'PUT') room.listed = contentOf(body).visibility === 'public';
      return method === 'PUT' ? {} : { visibility: room.listed ? 'public' : 'private' };
    }
    const [, alias] = path.match(/\/directory\/room\/(.+)$/) ?? [];
    if (alias) return this.ofAlias(decodeURIComponent(alias), method, contentOf(body), account);
    return undefined;
  }

  private ofRoom(
    roomId: string,
    method: string,
    rest: string,
    body?: JsonValue
  ): JsonValue | undefined {
    const room = this.rooms.get(roomId);
    if (!room) throw notFound();
    if (method === 'GET' && rest === 'aliases') return { aliases: room.local ?? [] };
    if (method === 'GET' && rest === 'state') {
      return Object.entries(room.state).flatMap(([type, events]) =>
        Object.entries(events).map(([stateKey, content]) => ({
          type,
          state_key: stateKey,
          content,
        }))
      );
    }
    if (method === 'GET' && rest.startsWith('state/')) {
      const [, type, stateKey = ''] = rest.split('/').map(decodeURIComponent);
      if (this.garbled) return null;
      const content = this.state(roomId, type, stateKey);
      if (content === undefined) throw notFound();
      return content;
    }
    if (method === 'POST' && rest === 'upgrade') {
      const version = String(contentOf(body).new_version);
      const next = `!next${version}:harbor.example`;
      this.set(roomId, 'm.room.tombstone', {
        body: 'This room has been replaced',
        replacement_room: next,
      });
      return { replacement_room: next };
    }
    return undefined;
  }

  private ofAlias(
    alias: string,
    method: string,
    body: Content,
    account: string
  ): JsonValue | undefined {
    const taken = [...this.rooms.values()].find((room) => room.local?.includes(alias));
    if (method === 'PUT') {
      const room = this.rooms.get(String(body.room_id));
      if (taken || !room || room.account !== account) {
        throw backendError('matrix', `Room alias ${alias} already exists.`, {
          status: 409,
          errcode: 'M_UNKNOWN',
        });
      }
      room.local = [...(room.local ?? []), alias];
      return {};
    }
    if (method === 'DELETE') {
      if (!taken) throw notFound();
      taken.local = taken.local?.filter((one) => one !== alias);
      return {};
    }
    return undefined;
  }

  private levels(roomId: string): { users: Record<string, number>; rest: number } {
    const { users, users_default: rest } = contentOf(this.state(roomId, 'm.room.power_levels'));
    return {
      users: contentOf(users) as Record<string, number>,
      rest: typeof rest === 'number' ? rest : 0,
    };
  }

  private creators(roomId: string): string[] {
    const { creators } = contentOf(this.state(roomId, 'm.room.create'));
    return Array.isArray(creators) ? (creators as string[]) : [];
  }

  private memberOf(roomId: string, fields: InventedRoom['members'][number]): Member {
    const { users, rest } = this.levels(roomId);
    const version = Number(contentOf(this.state(roomId, 'm.room.create')).room_version);
    const founder = version >= 12 && this.creators(roomId).includes(fields.userId);
    return member({ powerLevel: founder ? undefined : users[fields.userId] ?? rest, ...fields });
  }

  private detailsOf(roomId: string): RoomDetails {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`No room ${roomId}`);
    const { room_version: version, predecessor } = contentOf(this.state(roomId, 'm.room.create'));
    const before = contentOf(predecessor);
    return roomDetails(room.summary, {
      version: String(version ?? '1'),
      creators: this.creators(roomId),
      powerLevels: this.state(roomId, 'm.room.power_levels') ?? {},
      membersLoaded: !room.membersOnTheirWay,
      predecessor: before.room_id as string | undefined,
      predecessorEventId: before.event_id as string | undefined,
    });
  }

  private spacesOf(account: string): SpaceNode[] {
    return [...this.rooms.values()]
      .filter((room) => room.account === account && room.summary.isSpace)
      .map(({ summary, state }) => ({
        roomId: summary.roomId,
        children: Object.entries(state['m.space.child'] ?? {}).flatMap(([roomId, content]) => {
          const { via } = contentOf(content);
          return Array.isArray(via) && via.length > 0
            ? [{ roomId, via: via as string[], suggested: false, ts: 1 }]
            : [];
        }),
      }));
  }
}
