// The pages of the settings that hold packs, on the mock backend: a room's
// packs and each of them, the account's own pack, and the packs it takes along
// from its rooms. The harness plays a homeserver behind it: state and account data that the
// streams carry once they are "synced", and that `raw.request` reads as the
// homeserver's current copy.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import { LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { EmojisPage } from '../src/app/features/preferences/pages/EmojisPage';
import { OwnPackPage } from '../src/app/features/preferences/pages/OwnPackPage';
import { RoomEmojisPage } from '../src/app/features/preferences/room/pages/RoomEmojisPage';
import { RoomProvider, useRoomAt } from '../src/app/features/preferences/room/room';
import { useSettingsAddress } from '../src/app/features/preferences/useSettingsPlace';
import { useRelevantPacks } from '../src/app/hooks/usePacks';
import { ImageUsage } from '../src/app/plugins/custom-emoji';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { StateEvent } from '../src/types/matrix/room';
import { AccountDataEvent } from '../src/types/matrix/accountData';
import { useAccount, useStreamItem, useStreamValue } from '../src/backend/hooks';
import type {
  AccountSummary,
  JsonValue,
  RoomStateEvent,
  RoomSummary,
} from '../src/backend/protocol.gen';
import {
  exposeMockBackend,
  type Call,
  Deferred,
  MockBackend,
  MockBackendProvider,
  ValueFixture,
  backendError,
  deferred,
  fixtureMediaClient,
} from './support/mockBackend';
import {
  EmoteRoomsContent,
  PackContent,
  PowerLevelsContent,
  roomDetails,
  roomSummary,
} from './support/fixtures';

const root = createRoot(document.getElementById('root')!);
document.documentElement.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);
const roomId = '!packs:example.org';
const userId = '@me:example.org';
const CLIENT_API = '/_matrix/client/v3';

// What the page writes is the app's JSON; what the harness sets is typed.
type Write =
  | { kind: 'room'; key: string; content: JsonValue }
  | { kind: 'account'; type: string; content: JsonValue };

type StateContent =
  | PackContent
  | PowerLevelsContent
  | { room_version: string }
  | Record<string, never>;
type AccountContent = PackContent | EmoteRoomsContent;

/** What the homeserver has at first, where a suite wants something else. */
type Seed = {
  /** The room's packs by state key. */
  packs?: Record<string, JsonValue>;
  /** The packs of a second room, "Other room", which only then exists. */
  otherPacks?: Record<string, JsonValue>;
  /** The personal pack; null for an account that never had one. */
  personal?: JsonValue;
  /** The packs enabled everywhere; null for an account that never chose any. */
  favorites?: JsonValue;
};

const otherRoomId = '!other:example.org';

/** One homeserver and the backend in front of it; a new one per mount. */
class World {
  readonly backend = new MockBackend({ account: userId });

  /** The rooms' state on the homeserver, by room and type, then state key. */
  private readonly state = new Map<string, Map<string, RoomStateEvent>>();

  private readonly accountData = new Map<string, JsonValue>();

  private readonly accountFixtures = new Map<string, ValueFixture<'accountData'>>();

  writes: Write[] = [];

  uploads: { size: number; type: string; url: string }[] = [];

  /** What fails: a pack's state key, a type of account data, or `upload`. */
  failure: string | undefined;

  /** While set, reads of the room's state wait for it: the suite releases them. */
  held: Deferred<void> | undefined;

  /** Reads of the room's state that have reached the hold. */
  heldReads = 0;

  private version = 0;

  private readonly details: ValueFixture<'room'>;

  constructor(editable: boolean, rooms: readonly string[]) {
    const { backend } = this;
    const summary = roomSummary({ roomId, name: 'Test space' });
    const other = roomSummary({ roomId: otherRoomId, name: 'Other room' });
    backend.keyed('rooms', {}, rooms.includes(otherRoomId) ? [summary, other] : [summary]);
    const powerLevels = { users: { [userId]: editable ? 100 : 0 } };
    this.details = backend.value(
      'room',
      { roomId },
      roomDetails(summary, { version: '10', powerLevels })
    );
    backend.onStream('roomState', (params, _account, b) =>
      rooms.includes(params.roomId)
        ? b.keyed(
            'roomState',
            params,
            Array.from(this.eventsOf(params.type, params.roomId).values())
          )
        : undefined
    );
    backend.onStream('accountData', (params, _account, b) => {
      if (params.roomId) return undefined;
      const fixture = b.value('accountData', params, this.accountData.get(params.type) ?? null);
      this.accountFixtures.set(params.type, fixture);
      return fixture;
    });
    backend.handle('raw.request', async ({ method, path }) => {
      if (method !== 'GET') throw backend.unsupported(`raw.request ${method} ${path}`);
      const stateMatch = path.match(
        /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/([^/]+)(?:\/([^/]*))?$/
      );
      if (stateMatch) {
        if (this.held) {
          this.heldReads += 1;
          await this.held.promise;
        }
        // An empty key can be left out of the path.
        const [, room, type, key = ''] = stateMatch.map((part) => part && decodeURIComponent(part));
        const event = room === roomId ? this.eventsOf(type).get(key) : undefined;
        if (!event) throw this.notFound();
        return event.content;
      }
      const accountMatch = path.match(
        /^\/_matrix\/client\/v3\/user\/([^/]+)\/account_data\/([^/]+)$/
      );
      if (accountMatch) {
        const content = this.accountData.get(decodeURIComponent(accountMatch[2]));
        if (content === undefined) throw this.notFound();
        return content;
      }
      if (path === '/_matrix/client/v1/media/config') return {};
      throw backend.unsupported(`raw.request ${method} ${path.replace(CLIENT_API, '')}`);
    });
    backend.handle('room.setState', async ({ roomId: room, type, stateKey, content }) => {
      if (room !== roomId) throw backend.unsupported(`room.setState in ${room}`);
      if (this.failure === stateKey) throw new Error(`Simulated failure: ${stateKey}`);
      this.writes.push({ kind: 'room', key: stateKey, content });
      return { eventId: this.setState(type, stateKey, content).eventId ?? '' };
    });
    backend.handle('account.setData', async ({ type, content, roomId: room }) => {
      if (room) throw backend.unsupported(`account.setData in ${room}`);
      if (this.failure === type) throw new Error('Simulated account failure');
      this.writes.push({ kind: 'account', type, content });
      this.setAccount(type, content);
      return null;
    });
    const eventsAsSent = (type: string, room: string) =>
      Array.from(this.eventsOf(type, room).values()).map((event) => ({
        type,
        state_key: event.stateKey,
        event_id: event.eventId,
        sender: event.sender,
        content: event.content,
      }));
    backend.handle('room.getState', async ({ roomId: room, type }) => eventsAsSent(type, room));
    backend.handle('room.getStates', async ({ roomIds, type }) =>
      roomIds.map((room) => ({ roomId: room, events: eventsAsSent(type, room) }))
    );
    backend.handle('media.upload', async ({ file, mimeType }) => {
      const staged = backend.staged.get(file.id);
      if (!staged) throw backend.unsupported(`media.upload of an unstaged file ${file.id}`);
      if (this.failure === 'upload') throw new Error('Simulated upload failure');
      const url = `mxc://example.org/uploaded${this.uploads.length + 1}`;
      this.uploads.push({ size: staged.size, type: mimeType, url });
      return { url };
    });
  }

  private notFound() {
    return backendError('matrix', 'Event not found.', { errcode: 'M_NOT_FOUND', status: 404 });
  }

  private eventsOf(type: string, room = roomId): Map<string, RoomStateEvent> {
    const place = `${room} ${type}`;
    let events = this.state.get(place);
    if (!events) {
      events = new Map();
      this.state.set(place, events);
    }
    return events;
  }

  /** Changes a room's state on the homeserver; `sync` also tells the device. */
  setState(
    type: string,
    key: string,
    content: StateContent | JsonValue,
    sync = true,
    room = roomId
  ): RoomStateEvent {
    const event: RoomStateEvent = {
      stateKey: key,
      eventId: `$state${this.version}`,
      sender: userId,
      ts: 1_700_000_000_000 + this.version,
      content,
    };
    this.version += 1;
    this.eventsOf(type, room).set(key, event);
    if (sync) {
      this.backend.fixture('roomState', { roomId: room, type })?.upsert(event);
      if (type === StateEvent.RoomPowerLevels) {
        this.details.set({ ...this.details.get(), powerLevels: content });
      }
    }
    return event;
  }

  /** Changes account data on the homeserver; `sync` also tells the device. */
  setAccount(type: string, content: AccountContent | JsonValue, sync = true) {
    this.accountData.set(type, content);
    if (sync) this.accountFixtures.get(type)?.set(content);
  }
}

let world: World | undefined;
let instance = 0;
/** What the worlds before the current one could not answer. */
const earlier: string[] = [];

function RelevantPacks() {
  const packs = useRelevantPacks(ImageUsage.Emoticon, roomId);
  return <output data-testid="relevant">{packs.map((p) => p.meta.name).join(',')}</output>;
}

/**
 * The user's power level as the page's `room` stream has it. The pack's
 * permission comes from the same stream, so once this shows the level the
 * pack view has it too.
 */
function PowerProbe() {
  const account = useAccount();
  const details = useStreamValue('room', { roomId }, account);
  const users = (details?.powerLevels as PowerLevelsContent | undefined)?.users;
  return <output data-testid="power">{users?.[account] ?? 'none'}</output>;
}

const WHO: AccountSummary = {
  account: userId,
  slot: 'slot-0',
  phase: 'ready',
  order: 0,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
};

function RoomPage({ summary }: { summary: RoomSummary }) {
  const here = useRoomAt(WHO, summary, false);
  if (!here.details) return null;
  return (
    <RoomProvider value={here}>
      <RoomEmojisPage />
    </RoomProvider>
  );
}

/** The page the address names, as the frame of the settings shows it. */
function App() {
  const account = useAccount();
  const { room, page } = useSettingsAddress() ?? {};
  const summary = useStreamItem('rooms', {}, account, roomId);
  return (
    <div style={{ maxWidth: '100%', minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {room && summary && <RoomPage summary={summary} />}
      {!room && (page === 'ownPack' ? <OwnPackPage /> : <EmojisPage />)}
      <RelevantPacks />
      <PowerProbe />
    </div>
  );
}

const inRoom = `/?settings=emojis&settingsRoom=${encodeURIComponent(roomId)}`;
/** Where each page is; the room's own packs by their state keys. */
const PLACES: Record<string, string> = {
  list: inRoom,
  room: `${inRoom}&settingsPack=`,
  unavailable: `${inRoom}&settingsPack=nowhere`,
  personal: '/?settings=ownPack',
  favorites: '/?settings=emojis',
};

let router: ReturnType<typeof createMemoryRouter> | undefined;

const content = (name: string): PackContent => ({
  pack: { display_name: name },
  images: { cat: { url: 'mxc://example.org/cat' } },
});

const current = (): World => {
  if (!world) throw new Error('Nothing is mounted');
  return world;
};

const api = {
  mount(mode = 'room', editable = true, seed: Seed = {}) {
    if (world) earlier.push(...world.backend.unhandled);
    const rooms = seed.otherPacks ? [roomId, otherRoomId] : [roomId];
    const made = new World(editable, rooms);
    world = made;
    made.setState(StateEvent.RoomCreate, '', { room_version: '10' }, false);
    made.setState(
      StateEvent.RoomPowerLevels,
      '',
      { users: { [userId]: editable ? 100 : 0 } },
      false
    );
    const {
      packs = { '': content('Cats'), dogs: content('Dogs') },
      otherPacks = {},
      personal = content('Personal'),
      favorites = { rooms: { [roomId]: { '': {} } } },
    } = seed;
    Object.entries(packs).forEach(([key, pack]) =>
      made.setState(StateEvent.PoniesRoomEmotes, key, pack, false)
    );
    Object.entries(otherPacks).forEach(([key, pack]) =>
      made.setState(StateEvent.PoniesRoomEmotes, key, pack, false, otherRoomId)
    );
    if (personal !== null) made.setAccount(AccountDataEvent.PoniesUserEmotes, personal);
    if (favorites !== null) made.setAccount(AccountDataEvent.PoniesEmoteRooms, favorites);
    exposeMockBackend(made.backend);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms });
    instance += 1;
    router = createMemoryRouter([{ path: '*', element: <App /> }], {
      initialEntries: [PLACES[mode]],
    });
    root.render(
      <Provider store={store} key={instance}>
        <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
          <MockBackendProvider backend={made.backend} media={fixtureMediaClient(userId)}>
            <MediaConfigProvider value={{}}>
              <HiddenMediaProvider value={makeHiddenMediaAtom(userId)}>
                <RouterProvider router={router} />
              </HiddenMediaProvider>
            </MediaConfigProvider>
          </MockBackendProvider>
        </ScreenSizeProvider>
      </Provider>
    );
  },
  /** Goes to another page, as the way back does. */
  go: (mode: string) => router?.navigate(PLACES[mode]),
  writes: () => current().writes,
  uploads: () => current().uploads,
  /** Everything the page asked of the backend, in order. */
  calls: () => JSON.parse(JSON.stringify(current().backend.calls)) as Call[],
  /** A pack changed from another device; `sync` also tells this one. */
  putPack: (key: string, pack: JsonValue, sync = true) =>
    current().setState(StateEvent.PoniesRoomEmotes, key, pack, sync),
  /** Account data changed from another device; `sync` also tells this one. */
  putAccount: (type: string, data: JsonValue, sync = true) =>
    current().setAccount(type, data, sync),
  unhandled: () => [...earlier, ...current().backend.unhandled],
  fail: (key?: string) => {
    current().failure = key;
  },
  /** Holds reads of the room's state until `release`. */
  hold: () => {
    current().held = deferred();
    current().heldReads = 0;
  },
  heldReads: () => current().heldReads,
  release: () => {
    current().held?.resolve();
    current().held = undefined;
  },
  remoteDelete: (key = '') => current().setState(StateEvent.PoniesRoomEmotes, key, {}),
  remoteChange: (key = '', sync = true) =>
    current().setState(StateEvent.PoniesRoomEmotes, key, content('Changed'), sync),
  deny: () => current().setState(StateEvent.RoomPowerLevels, '', { users: { [userId]: 0 } }),
  /** Leaves or joins the room, as the room list then has it. */
  membership: (membership: RoomSummary['membership']) => {
    const rooms = current().backend.fixture('rooms', {});
    const summary = rooms?.get(roomId);
    if (summary) rooms?.upsert({ ...summary, membership });
  },
};
declare global {
  interface Window {
    packManagement: typeof api;
  }
}
window.packManagement = api;
