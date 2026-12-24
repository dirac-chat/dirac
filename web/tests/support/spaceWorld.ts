// An invented space with its rooms, for the harness pages of a space: every
// room is kept as a homeserver keeps it, by its state events. What a page
// writes is read back from there, and comes back in the streams.
import { namesShared } from './namesShared';
import type {
  AccountSummary,
  JsonValue,
  RoomSummary,
  SpaceNode,
} from '../../src/backend/protocol.gen';
import { AccountDataEvent } from '../../src/types/matrix/accountData';
import { arrangedContent, arrangedType } from './arrange';
import { member, noUnread, roomDetails, roomSummary } from './fixtures';
import { KeyedFixture, MockBackend, ValueFixture, backendError } from './mockBackend';
import ada from '../fixtures/portraits/ada.svg';
import finn from '../fixtures/portraits/finn.svg';
import iris from '../fixtures/portraits/iris.svg';
import mika from '../fixtures/portraits/mika.svg';
import nova from '../fixtures/portraits/nova.svg';
import owl from '../fixtures/portraits/owl.svg';
import studio from '../fixtures/portraits/studio.svg';
import tomas from '../fixtures/portraits/tomas.svg';

export const SERVER = 'harbor.example';
/** Whose page it is. */
export const MIKA = `@mika:${SERVER}`;

const signedIn = (
  account: string,
  displayName: string,
  avatarUrl: string,
  order: number
): AccountSummary => ({
  account,
  slot: `slot-${order}`,
  signIn: `sign-in-${order}`,
  phase: 'ready',
  userId: account,
  deviceId: 'DESK',
  homeserver: `https://${account.split(':')[1]}`,
  displayName,
  avatarUrl,
  order,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
});
const ACCOUNTS = [
  signedIn(MIKA, 'Mika Arai', mika, 0),
  signedIn('@m.arai:lumen.example', 'Mika · Lumen Studio', studio, 1),
  signedIn('@nightowl:sky.example', 'nightowl', owl, 2),
];
export const SKY = `!nightsky:${SERVER}`;
export const LOCAL = `!local:${SERVER}`;
export const STEPS = `!steps:${SERVER}`;
const room = (name: string) => `!${name}:${SERVER}`;

/** A picture for a room: one shape on one color. */
const picture = (background: string, shape: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${background}"/><path d="${shape}" fill="#fff"/></svg>`
  )}`;
const STAR = 'M20 8l3 9 9 3-9 3-3 9-3-9-9-3 9-3z';
const BUBBLE = 'M9 12h22v13H19l-6 6v-6H9z';
const HILLS = 'M4 30l9-14 6 8 5-6 12 12z';

type Content = Record<string, unknown>;
type Kept = {
  summary: RoomSummary;
  /** By type and state key. */
  state: Map<string, Content>;
  /** Whether the homeserver tells those who are not in it of it. */
  told: boolean;
};

const stateId = (type: string, key: string) => `${type}\n${key}`;

export type SpaceWorldOptions = {
  /** Mika's level in the spaces. */
  admin?: boolean;
  /** Few rooms: no field to find one. */
  few?: boolean;
  /** This many more rooms in the space. */
  more?: number;
  accounts?: number;
  /** Who can join the space. */
  joinRule?: string;
  empty?: boolean;
  /** The version the homeserver gives new rooms. */
  version?: string;
};

export class SpaceWorld {
  readonly backend: MockBackend;

  readonly rooms = new Map<string, Kept>();

  private readonly summaries: KeyedFixture<'rooms'>;

  private readonly spaces: KeyedFixture<'spaces'>;

  private readonly details = new Map<string, ValueFixture<'room'>[]>();

  private readonly data = new Map<string, JsonValue>();

  private readonly dataFixtures = new Map<string, ValueFixture<'accountData'>[]>();

  /** How answers of the listing behave: `hold` keeps them, a text fails them. */
  listing: 'answer' | 'hold' | string = 'answer';

  private held: Array<() => void> = [];

  /** A join, or a write of this kind, fails with these words. */
  readonly failing: Record<string, string> = {};

  /** Writes wait until `releaseWrites`. */
  holdWrites = false;

  private heldWrites: Array<() => void> = [];

  /** Addresses that belong to a room already. */
  readonly taken = new Set([`#books:${SERVER}`]);

  /** Rooms made here reach the list of rooms only with `arrive`. */
  holdArrival = false;

  private arriving: Array<() => void> = [];

  /** Rooms made that the app has not heard of yet. */
  private unheard = new Set<string>();

  private readonly version: string;

  constructor(options: SpaceWorldOptions = {}) {
    this.backend = new MockBackend({ account: MIKA });
    this.version = options.version ?? '12';
    const { backend } = this;
    const others = ACCOUNTS.filter(({ account }) => account !== MIKA);
    const own = ACCOUNTS.filter(({ account }) => account === MIKA);
    backend
      .fixture('accounts', {}, null)
      ?.reset([...own, ...others.slice(0, (options.accounts ?? 3) - 1)]);
    this.fill(options);
    const joined = [...this.rooms.values()].filter(
      ({ summary }) => summary.membership !== 'left' || summary.joinedCount < 0
    );
    this.summaries = backend.keyed(
      'rooms',
      {},
      joined.map(({ summary }) => summary)
    );
    this.spaces = backend.keyed('spaces', {}, this.nodes());
    backend.keyed('typingRooms', {}, []);
    backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
    backend.onStream('typing', () => new ValueFixture<'typing'>(backend, []));
    backend.onStream('replacedPeople', () => new ValueFixture<'replacedPeople'>(backend, []));
    backend.onStream('heldHistory', () => new ValueFixture<'heldHistory'>(backend, []));
    backend.onStream('presence', () => new KeyedFixture<'presence'>(backend, 'userId', []));
    backend.onStream('room', ({ roomId }) => {
      const fixture = new ValueFixture<'room'>(backend, this.detailsOf(roomId));
      this.details.set(roomId, [...(this.details.get(roomId) ?? []), fixture]);
      return fixture;
    });
    const people = [
      member({ userId: `@finn:${SERVER}`, displayName: 'Finn', avatarUrl: finn, powerLevel: 100 }),
      member({
        userId: `@iris:${SERVER}`,
        displayName: 'Iris Vale',
        avatarUrl: iris,
        powerLevel: 50,
      }),
      member({ userId: `@nova:${SERVER}`, displayName: 'Nova', avatarUrl: nova, powerLevel: 50 }),
      member({
        userId: '@ada:lumen.example',
        displayName: 'Ada Brook',
        avatarUrl: ada,
        powerLevel: 0,
      }),
      member({
        userId: MIKA,
        displayName: 'Mika Arai',
        avatarUrl: mika,
        powerLevel: options.admin ? 100 : 0,
      }),
      member({
        userId: '@tomas:sky.example',
        displayName: 'Tomas Rey',
        avatarUrl: tomas,
        powerLevel: 0,
      }),
    ];
    backend.onStream('members', () => new KeyedFixture<'members'>(backend, 'userId', people));
    backend.onStream('roomState', () => new KeyedFixture<'roomState'>(backend, 'stateKey', []));
    backend.onStream('accountData', ({ type }) => {
      const fixture = new ValueFixture<'accountData'>(backend, this.data.get(type) ?? null);
      this.dataFixtures.set(type, [...(this.dataFixtures.get(type) ?? []), fixture]);
      return fixture;
    });
    this.write(AccountDataEvent.CinnySpaces, {
      sidebar: [SKY, { id: 'folder', name: 'Out there', content: [LOCAL] }],
      later: { kept: true },
    });
    this.answer();
  }

  /** Global account data, as it is kept now. */
  kept(type: string): JsonValue | undefined {
    return this.data.get(type);
  }

  write(type: string, content: JsonValue) {
    this.data.set(type, content);
    this.dataFixtures.get(type)?.forEach((fixture) => fixture.set(content));
  }

  private put(
    roomId: string,
    fields: Partial<RoomSummary> & Pick<RoomSummary, 'name'>,
    { levels, told = true }: { levels?: Content; told?: boolean } = {}
  ) {
    const summary = roomSummary({ roomId, joinRule: 'public', ...fields });
    const rule: Content = { join_rule: summary.joinRule };
    if (summary.joinRule === 'restricted') {
      rule.allow = [{ type: 'm.room_membership', room_id: SKY }];
    }
    this.rooms.set(roomId, {
      summary,
      told,
      state: new Map([
        [stateId('m.room.power_levels', ''), levels ?? { users: { [`@finn:${SERVER}`]: 100 } }],
        [stateId('m.room.join_rules', ''), rule],
      ]),
    });
  }

  private list(spaceId: string, roomId: string, content: Content = {}) {
    this.rooms
      .get(spaceId)
      ?.state.set(stateId('m.space.child', roomId), { via: [SERVER], note: 'kept', ...content });
  }

  private fill({ admin, few, more = 0, joinRule = 'public', empty }: SpaceWorldOptions) {
    const levels: Content = {
      users: { [`@finn:${SERVER}`]: 100, ...(admin ? { [MIKA]: 100 } : {}) },
      state_default: 50,
      invite: joinRule === 'invite' ? 50 : 0,
    };
    const space = { isSpace: true, roomType: 'm.space' };
    this.put(
      SKY,
      {
        ...space,
        name: 'Night Sky',
        avatarUrl: picture('#223a7a', STAR),
        joinedCount: 212,
        joinRule,
        topic:
          'For everyone who stays up late for the right reasons. We meet every second Saturday on the ridge, share pictures, lend each other gear and help newcomers find their first planet.',
      },
      { levels }
    );
    if (empty) return;
    const left = { membership: 'left' as const };
    const rooms: [string, Partial<RoomSummary> & { name: string }, Content?][] = [
      [
        'welcome',
        {
          name: 'Welcome',
          topic: 'Say hello and read the house rules.',
          joinedCount: 210,
          avatarUrl: picture('#f2b544', BUBBLE),
        },
        { suggested: true },
      ],
      [
        'news',
        {
          name: 'Announcements',
          topic: 'Dates and places. Questions go to General.',
          joinedCount: 208,
          avatarUrl: picture('#d9534f', STAR),
          unread: { ...noUnread(), messages: 3, activity: true, dot: true },
        },
      ],
      [
        'general',
        {
          name: 'General',
          heroes: [
            { userId: `@finn:${SERVER}`, displayName: 'Finn', avatarUrl: finn },
            { userId: `@iris:${SERVER}`, displayName: 'Iris Vale', avatarUrl: iris },
            { userId: '@ada:lumen.example', displayName: 'Ada Brook', avatarUrl: ada },
          ],
          topic: 'Everyday talk. Be kind, stay curious.',
          joinedCount: 187,
          joinRule: 'restricted',
          avatarUrl: picture('#3b7fc4', BUBBLE),
        },
      ],
      [
        'astro',
        {
          name: 'Astrophotography',
          topic:
            'Frames, stacks and the weather that ruins them. Exposure data in the caption, please.',
          joinedCount: 48,
          joinRule: 'restricted',
          avatarUrl: picture('#1c2450', HILLS),
          unread: {
            ...noUnread(),
            messages: 5,
            notifications: 2,
            mentions: 2,
            activity: true,
            dot: true,
          },
        },
      ],
      [
        'trips',
        {
          name: 'Field trips',
          topic: 'Who drives, who brings what, and where we meet.',
          joinedCount: 63,
          joinRule: 'restricted',
          avatarUrl: picture('#4a9c63', HILLS),
          unread: { ...noUnread(), messages: 1, activity: true, dot: true },
        },
      ],
      [
        'gear',
        {
          ...left,
          name: 'Gear',
          topic: 'Lend, borrow, sell and repair. No shops, please.',
          joinedCount: 57,
        },
        { suggested: true },
      ],
      [
        'editing',
        {
          ...left,
          name: 'Editing',
          topic:
            'Stacking, noise and color. Bring your raw files and tell us what you tried already. Pinned: a guide for the usual programs, and the settings most of us use for the Milky Way in summer, see https://sky.example/guide.',
          joinedCount: 29,
          joinRule: 'restricted',
        },
      ],
      [
        'talk',
        {
          name: 'Late night talk',
          topic: 'Drop in whenever you are awake.',
          joinedCount: 90,
          roomType: 'org.matrix.msc3417.call',
          hasActiveCall: true,
          call: {
            participants: [`@finn:${SERVER}`, `@iris:${SERVER}`, `@nova:${SERVER}`],
            devices: 3,
            mine: false,
            members: [],
          },
        },
      ],
      [
        'committee',
        {
          ...left,
          name: 'Committee',
          topic: 'Planning for the year.',
          joinedCount: 6,
          joinRule: 'invite',
        },
      ],
      [
        'telescope',
        {
          ...left,
          name: 'Building your own telescope from a cardboard tube, two lenses and far too much patience',
          topic: 'Mirrors, mounts and mistakes.',
          joinedCount: 18,
        },
      ],
      [
        'radio',
        {
          ...left,
          name: 'Radio astronomy',
          topic: 'Listening instead of looking.',
          joinedCount: 11,
        },
      ],
    ];
    (few ? rooms.slice(0, 5) : rooms).forEach(([id, fields, link], index) => {
      this.put(room(id), fields);
      this.list(SKY, room(id), { order: String.fromCharCode(98 + index), ...link });
    });
    if (few) return;
    this.put(room('gone'), { ...left, name: 'Never told', joinRule: 'invite' }, { told: false });
    this.list(SKY, room('gone'), { order: 'z' });
    Array.from({ length: more }, (_, index) => {
      const id = room(`more${index}`);
      this.put(id, {
        ...(index % 3 ? left : {}),
        name: `Comets ${index + 1}`,
        topic: 'A small room for one subject.',
        joinedCount: (index * 7) % 60,
      });
      this.list(SKY, id);
      return id;
    });
    this.put(
      LOCAL,
      { ...space, name: 'Local groups', joinedCount: 74, avatarUrl: picture('#e08a3c', HILLS) },
      { levels }
    );
    this.list(SKY, LOCAL, { order: 'b' });
    this.put(room('harbor'), { name: 'Harbor Town', topic: 'Meets on the pier.', joinedCount: 31 });
    this.put(room('north'), {
      ...left,
      name: 'North Coast',
      topic: 'Dark skies, cold fingers.',
      joinedCount: 22,
    });
    this.list(LOCAL, room('harbor'), { order: 'a' });
    this.list(LOCAL, room('north'), { order: 'b' });
    this.put(STEPS, {
      ...left,
      ...space,
      name: 'First steps',
      topic: 'Your first telescope, your first planet, no silly questions.',
      joinedCount: 96,
      avatarUrl: picture('#7aa95c', STAR),
    });
    this.list(SKY, STEPS, { order: 'c', suggested: true });
  }

  /** The joined spaces with what they list, as the backend has them. */
  private nodes(): SpaceNode[] {
    return [...this.rooms.entries()]
      .filter(([, { summary }]) => summary.isSpace && summary.membership === 'joined')
      .map(([roomId, { state }]) => ({
        roomId,
        children: [...state.entries()]
          .filter(([key, { via }]) => key.startsWith('m.space.child\n') && Array.isArray(via))
          .map(([key, content]) => ({
            roomId: key.split('\n')[1],
            via: content.via as string[],
            ...(typeof content.order === 'string' ? { order: content.order } : {}),
            suggested: content.suggested === true,
            ts: 1_700_000_000_000,
          })),
      }));
  }

  private detailsOf(roomId: string) {
    const kept = this.rooms.get(roomId);
    if (!kept) throw new Error(`no room ${roomId}`);
    return roomDetails(kept.summary, {
      powerLevels: (kept.state.get(stateId('m.room.power_levels', '')) ?? {}) as JsonValue,
      creators: [`@finn:${SERVER}`],
    });
  }

  /** Changes what is known of a room, for the page and for the homeserver. */
  change(roomId: string, fields: Partial<RoomSummary>) {
    const kept = this.rooms.get(roomId);
    if (!kept) return;
    kept.summary = { ...kept.summary, ...fields };
    this.summaries.upsert(kept.summary);
    if (kept.summary.isSpace) this.spaces.reset(this.nodes());
    this.details.get(roomId)?.forEach((fixture) => fixture.set(this.detailsOf(roomId)));
  }

  /** Writes a state event, by this page or by anyone else. */
  setState(roomId: string, type: string, key: string, content: Content) {
    const kept = this.rooms.get(roomId);
    if (!kept) return;
    kept.state.set(stateId(type, key), content);
    if (type === 'm.space.child') this.spaces.reset(this.nodes());
    if (type === 'm.room.power_levels') {
      this.details.get(roomId)?.forEach((fixture) => fixture.set(this.detailsOf(roomId)));
    }
  }

  stateOf(roomId: string, type: string, key: string): Content | undefined {
    return this.rooms.get(roomId)?.state.get(stateId(type, key));
  }

  /** A new room, made by someone else and listed in a space. */
  add(spaceId: string, id: string, name: string) {
    this.put(room(id), { name, membership: 'left', joinedCount: 1 });
    this.setState(spaceId, 'm.space.child', room(id), { via: [SERVER] });
  }

  release() {
    const waiting = this.held;
    this.held = [];
    waiting.forEach((go) => go());
  }

  releaseWrites() {
    const waiting = this.heldWrites;
    this.heldWrites = [];
    waiting.forEach((go) => go());
  }

  arrive() {
    const waiting = this.arriving;
    this.arriving = [];
    waiting.forEach((go) => go());
  }

  /** Makes a room as a homeserver does, out of the body of `POST /createRoom`. */
  private make(request: Content): string {
    const made = [...this.rooms.keys()].filter((id) => id.startsWith('!made')).length + 1;
    const roomId = room(`made${made}`);
    const creation = (request.creation_content ?? {}) as Content;
    const initial = (request.initial_state ?? []) as {
      type: string;
      state_key?: string;
      content: Content;
    }[];
    const rule = initial.find(({ type }) => type === 'm.room.join_rules')?.content.join_rule;
    this.put(
      roomId,
      {
        name: request.name as string,
        topic: request.topic as string | undefined,
        joinedCount: 1,
        joinRule: rule as string,
        ...(creation.type ? { roomType: creation.type as string } : {}),
        ...(creation.type === 'm.space' ? { isSpace: true } : {}),
      },
      { levels: { events: { 'm.room.power_levels': 100 }, users_default: 0, state_default: 50 } }
    );
    const kept = this.rooms.get(roomId);
    initial.forEach(({ type, state_key: key, content }) =>
      kept?.state.set(stateId(type, key ?? ''), content)
    );
    const arrive = () => {
      this.unheard.delete(roomId);
      if (kept) this.summaries.upsert(kept.summary);
      this.spaces.reset(this.nodes());
    };
    this.unheard.add(roomId);
    if (this.holdArrival) this.arriving.push(arrive);
    // Later than the answer, as over a real connection.
    else window.setTimeout(arrive, 30);
    return roomId;
  }

  private describe(roomId: string) {
    const { summary, told } = this.rooms.get(roomId) ?? {};
    if (!summary || (!told && summary.membership !== 'joined')) return undefined;
    return {
      room_id: roomId,
      name: summary.name,
      topic: summary.topic,
      avatar_url: summary.avatarUrl,
      num_joined_members: summary.joinedCount,
      join_rule: summary.joinRule,
      room_type: summary.roomType,
      world_readable: false,
      guest_can_join: false,
      children_state: [],
    };
  }

  private async hierarchy(spaceId: string): Promise<JsonValue> {
    if (this.listing === 'hold') {
      await new Promise<void>((resolve) => {
        this.held.push(resolve);
      });
    }
    if (this.listing !== 'answer' && this.listing !== 'hold') {
      throw backendError('network', this.listing);
    }
    const children = [...(this.rooms.get(spaceId)?.state.keys() ?? [])]
      .filter((key) => key.startsWith('m.space.child\n'))
      .map((key) => key.split('\n')[1]);
    return {
      rooms: [spaceId, ...children].map((id) => this.describe(id)).filter(Boolean),
    } as JsonValue;
  }

  private async putState(roomId: string, type: string, stateKey: string, content: Content) {
    if (this.holdWrites) {
      await new Promise<void>((resolve) => {
        this.heldWrites.push(resolve);
      });
    }
    const why = this.failing[type];
    if (why) throw backendError('matrix', why, { status: 403, errcode: 'M_FORBIDDEN' } as never);
    this.setState(roomId, type, stateKey, content);
  }

  private answer() {
    const { backend } = this;
    backend.handle('raw.request', async ({ method, path, body }) => {
      const parts = path.split('/').map(decodeURIComponent);
      if (method === 'GET' && parts[parts.length - 1] === 'hierarchy') {
        return this.hierarchy(parts[parts.length - 2]);
      }
      const state = parts.indexOf('state');
      if (method === 'GET' && parts[4] === 'rooms' && state === 6) {
        const content = this.stateOf(parts[5], parts[7], parts[8] ?? '');
        if (!content) {
          throw backendError('matrix', 'Event not found.', {
            status: 404,
            errcode: 'M_NOT_FOUND',
            error: 'Event not found.',
          } as never);
        }
        return content as JsonValue;
      }
      // Straight to the homeserver, which has every room it made.
      if (method === 'PUT' && parts[4] === 'rooms' && state === 6) {
        await this.putState(parts[5], parts[7], parts[8] ?? '', body as Content);
        return { event_id: '$written' };
      }
      if (parts[parts.length - 1] === 'capabilities') {
        const available = {
          7: 'stable',
          9: 'stable',
          11: 'stable',
          12: 'stable',
          next: 'unstable',
        };
        return {
          capabilities: { 'm.room_versions': { default: this.version, available } },
        } as JsonValue;
      }
      if (path.endsWith('/media/config')) return { 'm.upload.size': 50_000_000 };
      if (parts[4] === 'directory' && parts[5] === 'room') {
        if (this.failing.directory) throw backendError('network', this.failing.directory);
        if (this.taken.has(parts[6])) return { room_id: room('somewhere'), servers: [SERVER] };
        throw backendError('matrix', 'Room alias not found.', {
          status: 404,
          errcode: 'M_NOT_FOUND',
          error: 'Room alias not found.',
        } as never);
      }
      throw backendError('bad_request', `no answer for ${method} ${path}`);
    });
    backend.handle('room.setState', async ({ roomId, type, stateKey, content }) => {
      // As the backend does before it has heard of a room from the homeserver.
      if (this.unheard.has(roomId)) throw backendError('not_found', `no room ${roomId}`);
      await this.putState(roomId, type, stateKey ?? '', content as Content);
      return { eventId: '$written' } as never;
    });
    backend.handle('media.upload', () => {
      if (this.failing.upload) throw backendError('network', this.failing.upload);
      return { url: `mxc://${SERVER}/new-picture` };
    });
    backend.handle('room.create', async ({ request }) => {
      if (this.holdWrites) {
        await new Promise<void>((resolve) => {
          this.heldWrites.push(resolve);
        });
      }
      if (this.failing.create === 'limit') {
        throw backendError('matrix', 'Too many requests', {
          status: 429,
          errcode: 'M_LIMIT_EXCEEDED',
          retryAfterMs: 90_000,
        } as never);
      }
      if (this.failing.create) throw backendError('matrix', this.failing.create);
      return { roomId: this.make(request as Content) };
    });
    backend.handle('room.join', async ({ idOrAlias }) => {
      if (this.failing.join) {
        throw backendError('matrix', this.failing.join, {
          status: 403,
          errcode: 'M_FORBIDDEN',
        } as never);
      }
      const kept = this.rooms.get(idOrAlias);
      this.change(idOrAlias, {
        membership: 'joined',
        joinedCount: (kept?.summary.joinedCount ?? 0) + 1,
      });
      return { roomId: idOrAlias };
    });
    backend.handle('room.leave', async ({ roomId }) => {
      if (this.failing.leave) throw backendError('network', this.failing.leave);
      this.change(roomId, { membership: 'left' });
      return null;
    });
    backend.handle('user.namesShared', (params) => namesShared(params));
    backend.handle('room.via', () => [SERVER, 'sky.example']);
    backend.handle('account.setData', ({ type, content }) => {
      if (this.failing[type]) throw backendError('network', this.failing[type]);
      this.write(type, content);
      return null;
    });
    backend.handle('account.arrange', (asked) => {
      const type = arrangedType(asked);
      if (this.failing[type]) throw backendError('network', this.failing[type]);
      this.write(type, arrangedContent(this.data.get(type), asked));
      return null;
    });
  }
}
