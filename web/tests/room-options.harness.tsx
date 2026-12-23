// What the settings of a room or a space, and its menus, send and store, on
// the mock backend. The harness plays the homeserver behind it: state events,
// account data, the room directory and the room's addresses, which the
// streams carry on once they are written. The suites `room-general`,
// `room-permissions`, `room-tools` and `room-menus` drive it.

import React, { ReactNode, useMemo, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { OverlayContainerProvider, PopOutContainerProvider, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { LightTheme, ThemeContextProvider } from '../src/app/hooks/useTheme';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { useRailPins } from '../src/app/hooks/useRailPins';
import { SpaceIdProvider } from '../src/app/hooks/useSpaceRooms';
import { CallEmbedProvider } from '../src/app/components/CallEmbedProvider';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { ClientRoomsNotificationPreferences } from '../src/app/pages/client/ClientRoomsNotificationPreferences';
import { RailGroupProvider } from '../src/app/pages/client/sidebar/RailSlot';
import { SpaceTabs } from '../src/app/pages/client/sidebar/SpaceTabs';
import { RoomNavItem } from '../src/app/features/room-nav/RoomNavItem';
import { RoomSettingsRenderer } from '../src/app/features/room-settings';
import { SpaceSettingsRenderer } from '../src/app/features/space-settings';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { roomSettingsAtom } from '../src/app/state/roomSettings';
import { spaceSettingsAtom } from '../src/app/state/spaceSettings';
import { Settings, settingsAtom } from '../src/app/state/settings';
import { useStreamStatus } from '../src/backend/hooks';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { StateEvent } from '../src/types/matrix/room';
import type {
  IndexState,
  IndexedRoom,
  JsonValue,
  RoomDetails,
  RoomPrefetch,
  RoomStateEvent,
  RoomSummary,
} from '../src/backend/protocol.gen';
import {
  Deferred,
  KeyedFixture,
  MockBackend,
  MockBackendProvider,
  ValueFixture,
  backendError,
  deferred,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { arrangedContent, arrangedType } from './support/arrange';
import { member, roomDetails, roomSummary } from './support/fixtures';

type Json = Record<string, JsonValue>;
type StateKey = [type: string, stateKey: string, content: Json];

export type MountOptions = {
  /** What is on the page: the settings opened, or a tile with its menu. */
  show?: 'settings' | 'room-menu' | 'rail';
  space?: boolean;
  /** The space the settings are opened in. */
  openedIn?: string;
  version?: string;
  creators?: string[];
  /** The content of the room's power levels; the user has 100 without one. */
  levels?: Json;
  /** State events beside the ones every room here has. */
  state?: StateKey[];
  /** State of other rooms and spaces, by their ID. */
  elsewhere?: Record<string, StateKey[]>;
  accountData?: Record<string, Json>;
  roomAccountData?: Record<string, Json>;
  addresses?: string[];
  listed?: boolean;
  /** Whether the backend fetches media ahead. */
  prefetch?: RoomPrefetch;
  index?: Partial<IndexedRoom> | null;
  settings?: Partial<Settings>;
  /** What this browser kept from before, by key. */
  stored?: Record<string, string>;
};

const me = '@me:example.org';
const roomId = '!workshop:example.org';
const CLIENT_API = '/_matrix/client/v3';
const SPACES = { '!guild:example.org': 'Guild', '!harbor:example.org': 'Harbor' };
const OTHER = '!annex:example.org';

/** Pictures at the homeserver's own addresses, which the suites answer. */
const media: MediaClient = {
  ...fixtureMediaClient(me),
  mxcUrlToHttp: (mxc) =>
    mxc.startsWith('mxc://')
      ? `https://matrix.example.org/_matrix/client/v1/media/thumbnail/${mxc.slice(6)}`
      : null,
};

const notFound = () =>
  backendError('matrix', 'Event not found.', { errcode: 'M_NOT_FOUND', status: 404 });

const text = (value: JsonValue | undefined): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/** One homeserver and the backend in front of it. */
class World {
  readonly backend: MockBackend;

  /** State by room, type and state key. */
  private readonly state = new Map<string, Map<string, Map<string, RoomStateEvent>>>();

  private readonly rooms: KeyedFixture<'rooms'>;

  private readonly details: ValueFixture<'room'>;

  private readonly accountData = new Map<string, JsonValue>();

  private readonly roomAccountData: KeyedFixture<'accountDataEvents'>;

  private addresses: string[];

  private listed: boolean;

  private choice: RoomPrefetch;

  private readonly index: ValueFixture<'searchIndex'>;

  private readonly options: MountOptions;

  private version = 0;

  /** Requests that fail, by `method what`, with the error each gets. */
  readonly failures = new Map<string, { message: string; status: number }>();

  /** Requests that wait, by `method what`. */
  readonly holds = new Map<string, Deferred<void>>();

  constructor(options: MountOptions) {
    this.options = options;
    this.backend = new MockBackend({
      account: me,
      displayName: 'Me',
      capabilities: options.prefetch ? ['mediaPrefetch'] : [],
    });
    this.addresses = options.addresses ?? [];
    this.listed = options.listed ?? false;
    this.choice = options.prefetch ?? 'default';
    Object.entries(options.accountData ?? {}).forEach(([type, content]) =>
      this.accountData.set(type, content)
    );
    const { backend } = this;
    const seed = (room: string, events: StateKey[]) =>
      events.forEach(([type, key, content]) => this.write(room, type, key, content));
    seed(roomId, [
      [StateEvent.RoomCreate, '', { room_version: options.version ?? '10' }],
      [StateEvent.RoomPowerLevels, '', options.levels ?? { users: { [me]: 100 } }],
      [StateEvent.RoomName, '', { name: 'Workshop' }],
      ...(options.state ?? []),
    ]);
    Object.entries(options.elsewhere ?? {}).forEach(([room, events]) => seed(room, events));

    const others = [
      ...Object.entries(SPACES).map(([id, name]) =>
        roomSummary({ roomId: id, name, isSpace: true, roomType: 'm.space' })
      ),
      roomSummary({ roomId: OTHER, name: 'Annex' }),
    ];
    this.rooms = backend.keyed('rooms', {}, [this.summaryNow(), ...others]);
    this.details = backend.value('room', { roomId }, this.detailsNow());
    others.forEach((summary) =>
      backend.value(
        'room',
        { roomId: summary.roomId },
        roomDetails(summary, { powerLevels: { users: { [me]: 100 } } })
      )
    );
    backend.keyed(
      'spaces',
      {},
      others
        .filter((summary) => summary.isSpace)
        .map((summary) => ({ roomId: summary.roomId, children: [], topLevel: true }))
    );
    backend.keyed('typingRooms', {}, []);
    backend.value('typing', { roomId }, []);
    backend.keyed('presence', { roomId }, []);
    // Of the people whose pictures show, once they have for a moment.
    backend.keyed('presence', { users: [me] }, []);
    backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
    backend.onStream('members', (params, _account, b) =>
      b.keyed('members', params, [member({ userId: me, displayName: 'Me' })])
    );
    backend.onStream('roomState', (params, _account, b) =>
      b.keyed('roomState', params, [...this.eventsOf(params.roomId, params.type).values()])
    );
    backend.onStream('accountData', (params, _account, b) =>
      b.value('accountData', params, this.accountData.get(params.type) ?? null)
    );
    this.roomAccountData = backend.keyed(
      'accountDataEvents',
      { roomId },
      Object.entries(options.roomAccountData ?? {}).map(([type, content]) => ({ type, content }))
    );
    this.index = backend.value('searchIndex', {}, this.indexNow(options.index ?? null));

    this.playState();
    this.playRequests();
    this.playRest();
  }

  /** Waits for a hold, or fails, as the suite asked for this request. */
  private async gate(what: string) {
    await this.holds.get(what)?.promise;
    const failure = this.failures.get(what);
    if (failure) {
      throw backendError('matrix', failure.message, {
        errcode: failure.status === 403 ? 'M_FORBIDDEN' : 'M_UNKNOWN',
        status: failure.status,
      });
    }
  }

  private playState() {
    const { backend } = this;
    backend.handle('room.setState', async ({ roomId: room, type, stateKey, content }) => {
      await this.gate(`room.setState ${type}`);
      return { eventId: this.setState(room, type, stateKey, content).eventId ?? '' };
    });
    backend.handle('room.getState', async ({ roomId: room, type, stateKey }) => {
      await this.gate(`room.getState ${type}`);
      return [...this.eventsOf(room, type).values()]
        .filter((event) => stateKey === undefined || event.stateKey === stateKey)
        .map((event) => this.raw(room, type, event));
    });
    backend.handle('event.raw', ({ eventId }) => {
      const found = this.rawState(roomId).find((event) => event.event_id === eventId);
      if (!found) throw notFound();
      return found;
    });
    backend.handle('timeline.sendConfirmed', async ({ eventType }) => {
      await this.gate(`timeline.sendConfirmed ${eventType}`);
      return { eventId: '$sent' };
    });
    backend.handle('account.setData', async ({ type, content, roomId: room }) => {
      await this.gate(`account.setData ${type}`);
      if (room) this.roomAccountData.upsert({ type, content });
      else this.setAccount(type, content);
      return null;
    });
    backend.handle('account.arrange', async (asked) => {
      const type = arrangedType(asked);
      await this.gate(`account.arrange ${type}`);
      this.setAccount(type, arrangedContent(this.accountData.get(type), asked));
      return null;
    });
  }

  private playRequests() {
    const { backend } = this;
    backend.handle('raw.request', async ({ method, path, body }) => {
      const parts = path.replace(`${CLIENT_API}/`, '').split('/').map(decodeURIComponent);
      const what = `${method} ${parts.join('/')}`;
      await this.gate(what);
      const [area, room, kind, type, key] = parts;
      if (what === 'GET joined_rooms')
        return { joined_rooms: this.rooms.all().map((r) => r.roomId) };
      if (what === `GET directory/list/room/${roomId}`) {
        return { visibility: this.listed ? 'public' : 'private' };
      }
      if (what === `PUT directory/list/room/${roomId}`) {
        this.listed = (body as Json).visibility === 'public';
        return {};
      }
      if (area === 'directory' && room === 'room') {
        if (method === 'PUT') this.addresses.push(kind);
        else this.addresses = this.addresses.filter((address) => address !== kind);
        return {};
      }
      if (method === 'POST' && kind === 'upgrade') return { replacement_room: '!new:example.org' };
      if (method === 'GET' && kind === 'aliases') return { aliases: [...this.addresses] };
      if (method === 'GET' && kind === 'state') {
        if (type === undefined) return this.rawState(room);
        const event = this.eventsOf(room, type).get(key ?? '');
        if (!event) throw notFound();
        return event.content;
      }
      if (method === 'GET' && area === 'user' && kind === 'account_data') {
        const content = this.accountData.get(type);
        if (content === undefined) throw notFound();
        return content;
      }
      throw backend.unsupported(`raw.request ${what}`);
    });
  }

  private playRest() {
    const { backend } = this;
    backend.handle('prefetch.roomChoice', async () => {
      await this.gate('prefetch.roomChoice');
      return this.choice;
    });
    backend.handle('prefetch.setRoomChoice', async ({ choice }) => {
      await this.gate('prefetch.setRoomChoice');
      this.choice = choice;
      return null;
    });
    backend.handle('search.pickRoom', async ({ picked }) => {
      await this.gate('search.pickRoom');
      this.index.set(this.indexNow({ ...this.index.get().rooms[0], picked }));
      return null;
    });
    backend.handle('search.forgetRoom', async () => {
      await this.gate('search.forgetRoom');
      this.index.set(this.indexNow(null));
      return null;
    });
    backend.handle('notifications.muteRoom', async ({ roomId: room, muted }) => {
      await this.gate('notifications.muteRoom');
      this.setMuted(room, muted);
      return null;
    });
    // Of a room whose row the pointer rests on.
    backend.handle('room.warm', async () => null);
    backend.handle('room.via', () => ['example.org']);
    backend.handle('call.transports', () => ({ transports: [], livekit: false }));
    backend.handle('media.cancelUpload', () => null);
    backend.handle('media.upload', async () => {
      await this.gate('media.upload');
      return { url: 'mxc://example.org/uploaded' };
    });
  }

  private eventsOf(room: string, type: string): Map<string, RoomStateEvent> {
    let types = this.state.get(room);
    if (!types) {
      types = new Map();
      this.state.set(room, types);
    }
    let events = types.get(type);
    if (!events) {
      events = new Map();
      types.set(type, events);
    }
    return events;
  }

  private raw(room: string, type: string, event: RoomStateEvent) {
    return {
      type,
      room_id: room,
      state_key: event.stateKey,
      event_id: event.eventId ?? '',
      sender: event.sender,
      origin_server_ts: event.ts ?? 0,
      content: event.content,
    };
  }

  private rawState(room: string) {
    return [...(this.state.get(room) ?? [])].flatMap(([type, events]) =>
      [...events.values()].map((event) => this.raw(room, type, event))
    );
  }

  private write(room: string, type: string, stateKey: string, content: JsonValue): RoomStateEvent {
    const event: RoomStateEvent = {
      stateKey,
      eventId: `$state${this.version}`,
      sender: me,
      ts: 1_700_000_000_000 + this.version,
      content,
    };
    this.version += 1;
    this.eventsOf(room, type).set(stateKey, event);
    return event;
  }

  /** Changes state on the homeserver and tells the device. */
  setState(room: string, type: string, stateKey: string, content: JsonValue): RoomStateEvent {
    const event = this.write(room, type, stateKey, content);
    this.backend.fixture('roomState', { roomId: room, type })?.upsert(event);
    if (room === roomId) {
      this.rooms.upsert(this.summaryNow());
      this.details.set(this.detailsNow());
    }
    return event;
  }

  /** Changes account data on the homeserver and tells the device. */
  setAccount(type: string, content: JsonValue) {
    this.accountData.set(type, content);
    this.backend.fixture('accountData', { type })?.set(content);
    this.backend.fixture('accountData', { type, afterSync: true })?.set(content);
  }

  private setMuted(room: string, muted: boolean) {
    const rule = {
      rule_id: room,
      enabled: true,
      actions: [],
      conditions: [{ kind: 'event_match', key: 'room_id', pattern: room }],
    };
    this.setAccount('m.push_rules', { global: { override: muted ? [rule] : [] } });
  }

  private content(type: string): Json {
    return (this.eventsOf(roomId, type).get('')?.content ?? {}) as Json;
  }

  /** The room as the room list has it, from its state. */
  private summaryNow(): RoomSummary {
    const { space } = this.options;
    return roomSummary({
      roomId,
      name: text(this.content(StateEvent.RoomName).name) ?? 'Empty room',
      topic: text(this.content(StateEvent.RoomTopic).topic),
      avatarUrl: text(this.content(StateEvent.RoomAvatar).url),
      joinRule: text(this.content(StateEvent.RoomJoinRules).join_rule),
      canonicalAlias: text(this.content(StateEvent.RoomCanonicalAlias).alias),
      encrypted: !!text(this.content(StateEvent.RoomEncryption).algorithm),
      ...(space ? { isSpace: true, roomType: 'm.space' } : {}),
    });
  }

  private detailsNow(): RoomDetails {
    return roomDetails(this.summaryNow(), {
      version: this.options.version ?? '10',
      creators: this.options.creators ?? [],
      powerLevels: this.content(StateEvent.RoomPowerLevels),
      historyVisibility: text(this.content(StateEvent.RoomHistoryVisibility).history_visibility),
    });
  }

  private indexNow(room: Partial<IndexedRoom> | null): IndexState {
    return {
      roomsKnown: true,
      enabled: true,
      settled: true,
      stamp: { revision: 1, session: 'harness' },
      withheld: 0,
      rooms: room
        ? [
            {
              roomId,
              messages: 0,
              picked: false,
              history: room.picked ? 'fetching' : 'notPicked',
              waitingForKeys: 0,
              missing: 0,
              progress: {
                headEvent: null,
                headTs: null,
                backToken: null,
                failures: 0,
                retryAt: null,
                pendingGaps: 0,
                nextGap: null,
              },
              ...room,
            },
          ]
        : [],
    };
  }
}

/** The spaces on the rail, in an account's group, as the rail has them. */
function Rail() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { pins, togglePin } = useRailPins(me);
  const group = useMemo(
    () => ({
      collapsed: false,
      animate: false,
      pinned: pins,
      kept: pins,
      standIns: new Set<string>(),
      togglePin,
    }),
    [pins, togglePin]
  );
  return (
    <div ref={scrollRef} style={{ width: 80 }}>
      <RailGroupProvider value={group}>
        <SpaceTabs scrollRef={scrollRef} embedded />
      </RailGroupProvider>
    </div>
  );
}

function Shown({ options }: { options: MountOptions }) {
  // The app lists its spaces only once the room list is there.
  const listed = useStreamStatus('rooms', {}, me) === 'ready';
  if (!listed) return null;
  if (options.show === 'rail') return <Rail />;
  if (options.show === 'room-menu') {
    return (
      <SpaceIdProvider value={options.openedIn ?? null}>
        <div style={{ width: 300 }}>
          <RoomNavItem roomId={roomId} selected={false} linkPath="/" />
        </div>
      </SpaceIdProvider>
    );
  }
  return null;
}

function Screen({ children }: { children: ReactNode }) {
  return <ScreenSizeProvider value={useScreenSize()}>{children}</ScreenSizeProvider>;
}

const portal = document.createElement('div');
portal.id = 'portalContainer';
document.body.append(portal);
document.body.classList.add(configClass, varsClass, LightTheme.id);
const root = createRoot(document.getElementById('root')!);
let world: World | undefined;
/** What the worlds before the current one could not answer. */
const earlier: string[] = [];
let instance = 0;

const current = (): World => {
  if (!world) throw new Error('Nothing is mounted');
  return world;
};

const api = {
  /** Shows a room's settings, or its tile, on a homeserver of its own. */
  mount(options: MountOptions = {}) {
    if (world) earlier.push(...world.backend.unhandled);
    localStorage.clear();
    Object.entries(options.stored ?? {}).forEach(([key, value]) =>
      localStorage.setItem(key, value)
    );
    world = new World(options);
    exposeMockBackend(world.backend);
    const store = createStore();
    store.set(settingsAtom, {
      ...store.get(settingsAtom),
      encryptedSearchIndex: true,
      ...options.settings,
    });
    store.set(allRoomsAtom, {
      type: 'INITIALIZE',
      rooms: [roomId, OTHER, ...Object.keys(SPACES)],
    });
    if ((options.show ?? 'settings') === 'settings') {
      const opened = { roomId, spaceId: options.openedIn };
      if (options.space) store.set(spaceSettingsAtom, opened);
      else store.set(roomSettingsAtom, opened);
    }
    instance += 1;
    root.render(
      <Provider store={store} key={instance}>
        <Screen>
          <OverlayContainerProvider value={portal}>
            <PopOutContainerProvider value={portal}>
              <ThemeContextProvider value={LightTheme}>
                <MemoryRouter>
                  <MockBackendProvider backend={world.backend} media={media}>
                    <CapabilitiesProvider
                      value={{
                        'm.room_versions': {
                          default: '11',
                          available: { '10': 'stable', '11': 'stable', '12': 'stable' },
                        },
                      }}
                    >
                      <MediaConfigProvider value={{}}>
                        <ClientInitStorageAtom>
                          <ClientRoomsNotificationPreferences>
                            <CallEmbedProvider>
                              <Shown options={options} />
                              <RoomSettingsRenderer />
                              <SpaceSettingsRenderer />
                            </CallEmbedProvider>
                          </ClientRoomsNotificationPreferences>
                        </ClientInitStorageAtom>
                      </MediaConfigProvider>
                    </CapabilitiesProvider>
                  </MockBackendProvider>
                </MemoryRouter>
              </ThemeContextProvider>
            </PopOutContainerProvider>
          </OverlayContainerProvider>
        </Screen>
      </Provider>
    );
  },
  unhandled: () => [...earlier, ...current().backend.unhandled],
  /** Fails a request, named `method what`, until `heal`. */
  fail: (what: string, message = 'Refused by the homeserver', status = 403) => {
    current().failures.set(what, { message, status });
  },
  heal: () => current().failures.clear(),
  /** Keeps a request waiting, named `method what`, until `release`. */
  hold: (what: string) => {
    current().holds.set(what, deferred());
  },
  release: () => {
    current().holds.forEach((hold) => hold.resolve());
    current().holds.clear();
  },
  /** Another device or person changes the room's state. */
  remoteState: (type: string, content: Json, stateKey = '') => {
    current().setState(roomId, type, stateKey, content);
  },
  /** Another device changes the account's data. */
  remoteAccount: (type: string, content: Json) => current().setAccount(type, content),
  /** What this browser keeps under a key. */
  stored: (key: string): unknown => JSON.parse(localStorage.getItem(key) ?? 'null'),
};
declare global {
  interface Window {
    roomOptions: typeof api;
  }
}
window.roomOptions = api;
