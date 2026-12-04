// The pack pages of the settings on the mock backend: a room's packs, the
// personal pack, the packs enabled everywhere and the pack editor. The
// harness plays a homeserver behind it: state and account data that the
// streams carry once they are "synced", and that `raw.request` reads as the
// homeserver's current copy.

import React, { ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import { LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { ImagePackView } from '../src/app/components/image-pack-view/ImagePackView';
import { RoomPacks } from '../src/app/features/common-settings/emojis-stickers/RoomPacks';
import { SettingsRoomProvider } from '../src/app/features/common-settings/settingsRoom';
import { GlobalPacks } from '../src/app/features/settings/emojis-stickers/GlobalPacks';
import { UserPack } from '../src/app/features/settings/emojis-stickers/UserPack';
import { useRelevantPacks } from '../src/app/hooks/usePacks';
import { ImagePack, ImageUsage, PackAddress } from '../src/app/plugins/custom-emoji';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { StateEvent } from '../src/types/matrix/room';
import { AccountDataEvent } from '../src/types/matrix/accountData';
import { useAccount, useStreamItem, useStreamValue } from '../src/backend/hooks';
import type { JsonValue, RoomStateEvent, RoomSummary } from '../src/backend/protocol.gen';
import {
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
document.body.classList.add(...LightTheme.classNames);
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

/** One homeserver and the backend in front of it; a new one per mount. */
class World {
  readonly backend = new MockBackend({ account: userId });

  /** The room's state on the homeserver, by type and state key. */
  private readonly state = new Map<string, Map<string, RoomStateEvent>>();

  private readonly accountData = new Map<string, JsonValue>();

  private readonly accountFixtures = new Map<string, ValueFixture<'accountData'>>();

  writes: Write[] = [];

  failure: string | undefined;

  /** While set, reads of the room's state wait for it: the suite releases them. */
  held: Deferred<void> | undefined;

  /** Reads of the room's state that have reached the hold. */
  heldReads = 0;

  private version = 0;

  private readonly details: ValueFixture<'room'>;

  constructor(editable: boolean) {
    const { backend } = this;
    const summary = roomSummary({ roomId, name: 'Test space' });
    backend.keyed('rooms', {}, [summary]);
    const powerLevels = { users: { [userId]: editable ? 100 : 0 } };
    this.details = backend.value(
      'room',
      { roomId },
      roomDetails(summary, { version: '10', powerLevels })
    );
    backend.onStream('roomState', (params, _account, b) =>
      params.roomId === roomId
        ? b.keyed('roomState', params, Array.from(this.eventsOf(params.type).values()))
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
        /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/([^/]+)\/([^/]*)$/
      );
      if (stateMatch) {
        if (this.held) {
          this.heldReads += 1;
          await this.held.promise;
        }
        const [, room, type, key] = stateMatch.map(decodeURIComponent);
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
    backend.handle('room.getState', async ({ roomId: room, type }) =>
      room === roomId
        ? Array.from(this.eventsOf(type).values()).map((event) => ({
            type,
            state_key: event.stateKey,
            event_id: event.eventId,
            sender: event.sender,
            content: event.content,
          }))
        : []
    );
  }

  private notFound() {
    return backendError('matrix', 'Event not found.', { errcode: 'M_NOT_FOUND', status: 404 });
  }

  private eventsOf(type: string): Map<string, RoomStateEvent> {
    let events = this.state.get(type);
    if (!events) {
      events = new Map();
      this.state.set(type, events);
    }
    return events;
  }

  /** Changes the room's state on the homeserver; `sync` also tells the device. */
  setState(type: string, key: string, content: StateContent, sync = true): RoomStateEvent {
    const event: RoomStateEvent = {
      stateKey: key,
      eventId: `$state${this.version}`,
      sender: userId,
      ts: 1_700_000_000_000 + this.version,
      content,
    };
    this.version += 1;
    this.eventsOf(type).set(key, event);
    if (sync) {
      this.backend.fixture('roomState', { roomId, type })?.upsert(event);
      if (type === StateEvent.RoomPowerLevels) {
        this.details.set({ ...this.details.get(), powerLevels: content });
      }
    }
    return event;
  }

  setAccount(type: string, content: AccountContent) {
    this.accountData.set(type, content);
    this.accountFixtures.get(type)?.set(content);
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

/** The room's settings context, from the `room` stream as its settings get it. */
function SettingsRoom({ children }: { children: ReactNode }) {
  const account = useAccount();
  const details = useStreamValue('room', { roomId }, account);
  const summary = useStreamItem('rooms', {}, account, roomId);
  if (!details || !summary) return null;
  return (
    <SettingsRoomProvider value={{ roomId, summary, details }}>{children}</SettingsRoomProvider>
  );
}

function App({ mode }: { mode: string }) {
  const [selected, setSelected] = useState<PackAddress | null | undefined>(() => {
    if (mode === 'room') return new PackAddress(roomId, '');
    if (mode === 'personal') return null;
    if (mode === 'unavailable') return new PackAddress('!missing:example.org', '');
    return undefined;
  });
  const [closed, setClosed] = useState(false);
  const close = () => {
    setSelected(undefined);
    setClosed(true);
  };
  const view = (pack: ImagePack) => {
    setSelected(pack.address ?? null);
    setClosed(false);
  };
  let content: ReactNode;
  if (selected !== undefined) {
    content = <ImagePackView address={selected ?? undefined} requestClose={close} />;
  } else if (mode === 'favorites') {
    content = <GlobalPacks onViewPack={view} />;
  } else if (mode === 'personal') {
    content = <UserPack onViewPack={view} />;
  } else {
    content = (
      <SettingsRoom>
        <RoomPacks onViewPack={view} />
      </SettingsRoom>
    );
  }
  return (
    <div style={{ maxWidth: '100%', minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {closed && <output data-testid="closed">Returned to packs</output>}
      {content}
      <RelevantPacks />
      <PowerProbe />
    </div>
  );
}

const content = (name: string): PackContent => ({
  pack: { display_name: name },
  images: { cat: { url: 'mxc://example.org/cat' } },
});

const current = (): World => {
  if (!world) throw new Error('Nothing is mounted');
  return world;
};

const api = {
  mount(mode = 'room', editable = true) {
    if (world) earlier.push(...world.backend.unhandled);
    world = new World(editable);
    world.setState(StateEvent.RoomCreate, '', { room_version: '10' }, false);
    world.setState(
      StateEvent.RoomPowerLevels,
      '',
      { users: { [userId]: editable ? 100 : 0 } },
      false
    );
    world.setState(StateEvent.PoniesRoomEmotes, '', content('Cats'), false);
    world.setState(StateEvent.PoniesRoomEmotes, 'dogs', content('Dogs'), false);
    world.setAccount(AccountDataEvent.PoniesUserEmotes, content('Personal'));
    world.setAccount(AccountDataEvent.PoniesEmoteRooms, { rooms: { [roomId]: { '': {} } } });
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
    instance += 1;
    root.render(
      <Provider store={store} key={instance}>
        <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
          <MockBackendProvider backend={world.backend} media={fixtureMediaClient(userId)}>
            <MediaConfigProvider value={{}}>
              <HiddenMediaProvider value={makeHiddenMediaAtom(userId)}>
                <App mode={mode} />
              </HiddenMediaProvider>
            </MediaConfigProvider>
          </MockBackendProvider>
        </ScreenSizeProvider>
      </Provider>
    );
  },
  writes: () => current().writes,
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
