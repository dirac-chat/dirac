// Real Search settings page, room picker and message-index worker; synthetic rooms, no account.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient, Room, MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { getMessageIndexClient } from '../src/app/features/message-index/MessageIndexClient';
import { buildIndexableEvent } from '../src/app/features/message-index/eventIndexUtils';
import { settingsAtom } from '../src/app/state/settings';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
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

const client = getMessageIndexClient();

async function prepare() {
  await client.init(me);
  if (!client.isPersistentStorageAvailable()) throw new Error('OPFS unavailable');
  if (empty) return;
  const seed = fixtures.flatMap((fixture) =>
    Array.from(
      { length: fixture.indexed ?? 0 },
      (_, i) =>
        buildIndexableEvent({
          eventId: `$seed-${fixture.id}-${i}`,
          roomId: fixture.id,
          sender: '@other:test',
          originServerTs: i,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: `seed ${i}` },
          myUserId: me,
        })!
    )
  );
  await client.indexEvents(seed);
}

document.body.classList.add(configClass, varsClass, ...LightTheme.classNames);
Object.assign(window, { searchHarness: { client, longName: LONG_NAME } });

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

prepare().then(() =>
  createRoot(document.getElementById('root')!).render(
    <Provider store={store}>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MatrixClientProvider value={mx}>
            <SpecVersionsProvider value={{ versions: ['v1.11'], unstable_features: {} }}>
              <ThemeContextProvider value={LightTheme}>
                <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
                  <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
                    <Harness />
                  </OverlayContainerProvider>
                </ScreenSizeProvider>
              </ThemeContextProvider>
            </SpecVersionsProvider>
          </MatrixClientProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </Provider>
  )
);
