// Real Search settings page and room picker over a backend that keeps a
// synthetic search index in memory; synthetic rooms, no account.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient, Room, MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { BackendClient, Transport } from '../src/backend/client';
import { AccountProvider, BackendProvider, useStreamSize } from '../src/backend/hooks';
import { Replica } from '../src/backend/replica';
import type {
  Commands,
  Down,
  IndexState,
  IndexedRoom,
  RoomSummary,
  Up,
} from '../src/backend/protocol.gen';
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
 * The backend of the page: the rooms of the fixtures, and an index that keeps
 * counts only. Picking a room that has no timeline fails, a while later.
 */
type Request = Extract<Up, { t: 'req' }>;
/** Narrows a request to one command: the client built its params to that type. */
const is = <M extends keyof Commands>(
  up: Request,
  method: M
): up is Request & { method: M; params: Commands[M]['params'] } => up.method === method;

/* eslint-disable class-methods-use-this */
class FakeBackend implements Transport {
  onMessage: (down: Down) => void = () => undefined;

  private subs = new Map<number, { stream: string; seq: number }>();

  readonly index = new Map<string, IndexedRoom>();

  private enabled = true;

  constructor() {
    if (empty) return;
    fixtures.forEach((fixture) => {
      if (fixture.indexed) this.index.set(fixture.id, this.row(fixture.id, fixture.indexed));
    });
  }

  private row = (roomId: string, messages: number, picked = false): IndexedRoom => ({
    roomId,
    messages,
    picked,
    history: picked ? 'fetching' : 'notPicked',
    waitingForKeys: 0,
  });

  state(): IndexState {
    return { enabled: this.enabled, settled: true, rooms: [...this.index.values()], removals: 0 };
  }

  private snapshot(stream: string): unknown {
    if (stream === 'searchIndex') return this.state();
    if (stream === 'rooms') {
      return fixtures.map(
        (fixture): RoomSummary => ({
          roomId: fixture.id,
          name: fixture.name,
          encrypted: fixture.encrypted !== false && !fixture.space,
          isSpace: !!fixture.space,
          membership: 'joined',
          isDirect: false,
          directTargets: [],
          heroes: [],
          joinedCount: 1,
          invitedCount: 0,
          tombstoned: false,
          unread: {
            messages: 0,
            notifications: 0,
            mentions: 0,
            muted: false,
            local: false,
            server: { notifications: 0, highlights: 0 },
            markedUnread: false,
            listed: 0,
          },
          hasActiveCall: false,
          favorite: false,
          lowPriority: false,
        })
      );
    }
    return undefined;
  }

  /** Sends the stream's state again to whoever watches it: the index's by default. */
  changed(stream = 'searchIndex') {
    this.subs.forEach((sub, id) => {
      if (sub.stream !== stream) return;
      const seq = sub.seq + 1;
      this.subs.set(id, { ...sub, seq });
      this.onMessage({ t: 'snap', sub: id, seq, data: this.snapshot(stream) });
    });
  }

  private async handle(up: Request): Promise<unknown> {
    if (is(up, 'search.pickRoom')) {
      const { roomId, picked } = up.params;
      const fixture = fixtures.find((f) => f.id === roomId);
      if (fixture?.liveEvent === false) {
        await new Promise((resolve) => {
          setTimeout(resolve, 1500);
        });
        throw new Error('the room timeline is not ready');
      }
      const known = this.index.get(roomId);
      this.index.set(roomId, this.row(roomId, known?.messages ?? 0, picked));
      return null;
    }
    if (is(up, 'search.forgetRoom')) {
      this.index.delete(up.params.roomId);
      return null;
    }
    if (is(up, 'search.reset')) {
      const { keepPicks } = up.params;
      [...this.index.values()].forEach((room) => {
        if (keepPicks && room.picked) this.index.set(room.roomId, this.row(room.roomId, 0, true));
        else this.index.delete(room.roomId);
      });
      return null;
    }
    if (is(up, 'search.setIndexing')) {
      this.enabled = up.params.enabled;
      return null;
    }
    throw new Error(`the harness does not answer ${up.method}`);
  }

  send(up: Up) {
    if (up.t === 'sub') {
      this.subs.set(up.id, { stream: up.stream, seq: 0 });
      const data = this.snapshot(up.stream);
      if (data !== undefined) this.onMessage({ t: 'snap', sub: up.id, seq: 0, data });
      return;
    }
    if (up.t === 'unsub') {
      this.subs.delete(up.id);
      return;
    }
    if (up.t !== 'req') return;
    this.handle(up).then(
      (result) => {
        this.onMessage({ t: 'res', id: up.id, ok: true, result });
        if (up.method.startsWith('search.')) this.changed();
      },
      (error: Error) =>
        this.onMessage({
          t: 'res',
          id: up.id,
          ok: false,
          error: { code: 'bad_request', message: error.message },
        })
    );
  }

  async stage(): Promise<never> {
    throw new Error('the harness takes no files');
  }
}

const backend = new FakeBackend();
const replica = new Replica(new BackendClient(backend), { linger: 0 });

/** Adds messages to a room's index, as the backend would while indexing. */
const grow = (roomId: string, count: number) => {
  const room = backend.index.get(roomId);
  if (!room) return;
  backend.index.set(roomId, { ...room, messages: room.messages + count });
  backend.changed();
};

document.body.classList.add(configClass, varsClass, ...LightTheme.classNames);
/** Renames a room, as a sync would while the page is open. */
const rename = (roomId: string, name: string) => {
  const fixture = fixtures.find((f) => f.id === roomId);
  if (!fixture) return;
  fixture.name = name;
  backend.changed('rooms');
};

const searchHarness = {
  grow,
  rename,
  roomStatus: (roomId: string) => backend.index.get(roomId) ?? null,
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
  // The client root keeps the room list open; the settings only look rooms up.
  useStreamSize('rooms', {}, me);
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
  <BackendProvider replica={replica}>
    <AccountProvider account={me}>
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
    </AccountProvider>
  </BackendProvider>
);
