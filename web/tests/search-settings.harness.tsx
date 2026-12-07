// Real Search settings page and room picker on the mock backend, which
// keeps a synthetic search index in memory; synthetic rooms, no account.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient, Room, MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import type { IndexState, IndexedRoom, RoomSummary } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  backendError,
  exposeMockBackend,
} from './support/mockBackend';
import { roomSummary } from './support/fixtures';
import { settingsAtom } from '../src/app/state/settings';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { MediaClientProvider } from '../src/app/hooks/useMediaClient';
import { SpecVersionsProvider } from '../src/app/hooks/useSpecVersions';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { SettingsModal } from '../src/app/components/SettingsModal';
import { Settings, SettingsPages } from '../src/app/features/settings/Settings';

const params = new URLSearchParams(window.location.search);
const mobile = params.has('mobile');
const empty = params.has('empty');
/** The index was written by a newer version; its first reset fails. */
let unopenable = params.has('newer');
let resetFails = unopenable;
const me = '@me:test';
const mx = createClient({ baseUrl: 'https://example.invalid', userId: me });
// The page must not reach a homeserver; profile/backfill requests fail locally.
mx.http.authedRequest = (() => Promise.reject(new Error('offline harness'))) as never;
mx.http.request = (() => Promise.reject(new Error('offline harness'))) as never;

const LONG_NAME = `A very long room name ${'that keeps going and going '.repeat(6)}end`;

type Fixture = {
  id: string;
  name: string;
  encrypted?: boolean;
  space?: boolean;
  indexed?: number;
  liveEvent?: boolean;
};

const fixtures: Fixture[] = [
  { id: '!a-indexed:test', name: 'Alpha indexed', indexed: 3 },
  { id: '!b-indexed:test', name: LONG_NAME, indexed: 2 },
  { id: '!c-indexed:test', name: 'Charlie indexed', indexed: 4 },
  { id: '!d-indexed:test', name: 'Delta indexed', indexed: 1 },
  { id: '!e-indexed:test', name: 'Echo indexed', indexed: 5 },
  { id: '!m-pick:test', name: 'Mango pick target' },
  { id: '!z-pick:test', name: 'Zulu pick target' },
  { id: '!n-notimeline:test', name: 'November no timeline', liveEvent: false },
  { id: '!o-stale:test', name: 'Oscar indexed no timeline', indexed: 1, liveEvent: false },
  { id: '!p-plain:test', name: 'Papaya unencrypted', encrypted: false },
  { id: '!s-space:test', name: 'Sierra space', space: true },
];

const state = (roomId: string, type: string, content: object) =>
  new MatrixEvent({ type, state_key: '', room_id: roomId, sender: me, content });

fixtures.forEach((fixture) => {
  const room = new Room(fixture.id, mx, me);
  const events = [
    state(fixture.id, 'm.room.create', fixture.space ? { type: 'm.space' } : {}),
    state(fixture.id, 'm.room.name', { name: fixture.name }),
  ];
  if (fixture.encrypted !== false && !fixture.space) {
    events.push(state(fixture.id, 'm.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }));
  }
  room.currentState.setStateEvents(events);
  room.recalculate();
  if (fixture.liveEvent !== false) {
    room.addLiveEvents(
      [
        new MatrixEvent({
          event_id: `$live-${fixture.id}`,
          room_id: fixture.id,
          sender: '@other:test',
          origin_server_ts: 1000,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'latest' },
        }),
      ],
      { addToState: false }
    );
  }
  mx.store.storeRoom(room);
});

const store = createStore();
store.set(settingsAtom, { ...store.get(settingsAtom), encryptedSearchIndex: true });
store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: fixtures.map((f) => f.id) });

/**
 * The backend of the page, on the mock backend: the rooms of the fixtures,
 * and an index that keeps counts only. Picking a room that has no timeline
 * fails, a while later.
 */
const backend = new MockBackend({ account: me });
const index = new Map<string, IndexedRoom>();
let enabled = true;

const row = (roomId: string, messages: number, picked = false): IndexedRoom => ({
  roomId,
  messages,
  picked,
  history: picked ? 'fetching' : 'notPicked',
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
});
if (!empty) {
  fixtures.forEach((fixture) => {
    if (fixture.indexed) index.set(fixture.id, row(fixture.id, fixture.indexed));
  });
}

const indexState = (): IndexState => ({
  roomsKnown: !unopenable,
  enabled,
  settled: true,
  rooms: unopenable ? [] : [...index.values()],
  stamp: { revision: 1, session: 'harness' },
  withheld: 0,
  ...(unopenable ? { unavailable: 'newer' as const } : {}),
});
const summary = (fixture: Fixture): RoomSummary =>
  roomSummary({
    roomId: fixture.id,
    name: fixture.name,
    joinedCount: 1,
    encrypted: fixture.encrypted !== false && !fixture.space,
    isSpace: !!fixture.space,
  });

const rooms = backend.keyed('rooms', {}, fixtures.map(summary));
const searchIndex = backend.value('searchIndex', {}, indexState());
/** Sends the index's state again, as the backend does after every change. */
const changed = () => searchIndex.set(indexState());

backend
  .handle('search.pickRoom', async ({ roomId, picked }) => {
    const fixture = fixtures.find((f) => f.id === roomId);
    if (fixture?.liveEvent === false) {
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      throw backendError('bad_request', 'the room timeline is not ready');
    }
    index.set(roomId, row(roomId, index.get(roomId)?.messages ?? 0, picked));
    changed();
    return null;
  })
  .handle('search.forgetRoom', ({ roomId }) => {
    index.delete(roomId);
    changed();
    return null;
  })
  .handle('search.reset', ({ keepPicks }) => {
    if (resetFails) {
      resetFails = false;
      throw backendError('storage', 'the index files could not be deleted');
    }
    unopenable = false;
    [...index.values()].forEach((room) => {
      if (keepPicks && room.picked) index.set(room.roomId, row(room.roomId, 0, true));
      else index.delete(room.roomId);
    });
    changed();
    return null;
  })
  .handle('search.setIndexing', (choice) => {
    enabled = choice.enabled;
    changed();
    return null;
  });
exposeMockBackend(backend);

/** Adds messages to a room's index, as the backend would while indexing. */
const grow = (roomId: string, count: number) => {
  const room = index.get(roomId);
  if (!room) return;
  index.set(roomId, { ...room, messages: room.messages + count });
  changed();
};

document.body.classList.add(configClass, varsClass, ...LightTheme.classNames);
/** Renames a room, as a sync would while the page is open. */
const rename = (roomId: string, name: string) => {
  const fixture = fixtures.find((f) => f.id === roomId);
  if (!fixture) return;
  fixture.name = name;
  rooms.upsert(summary(fixture));
};

const searchHarness = {
  grow,
  rename,
  roomStatus: (roomId: string) => index.get(roomId) ?? null,
  longName: LONG_NAME,
};
declare global {
  interface Window {
    searchHarness: typeof searchHarness;
  }
}
window.searchHarness = searchHarness;

function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <output data-testid="settings-state">{open ? 'open' : 'closed'}</output>
      {open && (
        <SettingsModal requestClose={() => setOpen(false)}>
          <Settings initialPage={SettingsPages.SearchPage} requestClose={() => setOpen(false)} />
        </SettingsModal>
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  // The mock backend keeps the room list open, as the client root does.
  <MockBackendProvider backend={backend}>
    <Provider store={store}>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MatrixClientProvider value={mx}>
            <MediaClientProvider value={mx}>
              <SpecVersionsProvider value={{ versions: ['v1.11'], unstable_features: {} }}>
                <ThemeContextProvider value={LightTheme}>
                  <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
                    <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
                      <Harness />
                    </OverlayContainerProvider>
                  </ScreenSizeProvider>
                </ThemeContextProvider>
              </SpecVersionsProvider>
            </MediaClientProvider>
          </MatrixClientProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </Provider>
  </MockBackendProvider>
);
