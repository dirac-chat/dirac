// The pages of the settings and of a room's settings, and two dialogs with
// controls of their own, on the mock backend, with everything on that shows
// more rows. One synthetic room, no account.
//
// `?settings=` and `?room=` take a page's name in `SettingsPages` and
// `RoomSettingsPage`, `?dialog=` takes `poll` or `jump`; `mobile` is the phone's layout.
import React, { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import type {
  PrefetchPool,
  PrefetchState,
  RoomPrefetch,
  RoomStateEvent,
} from '../src/backend/protocol.gen';
import { useAccount, useStreamItem, useStreamValue } from '../src/backend/hooks';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { roomDetails, roomSummary } from './support/fixtures';
import { settingsAtom } from '../src/app/state/settings';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { RoomSettingsPage } from '../src/app/state/roomSettings';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { SettingsModal } from '../src/app/components/SettingsModal';
import { PollCreateDialog } from '../src/app/components/poll-create/PollCreateDialog';
import { Settings, SettingsPages } from '../src/app/features/settings/Settings';
import { RoomSettings } from '../src/app/features/room-settings/RoomSettings';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { SettingsRoomProvider } from '../src/app/features/common-settings/settingsRoom';
import { JumpToTime } from '../src/app/features/room/jump-to-time/JumpToTime';

const params = new URLSearchParams(window.location.search);
const settingsPage = params.get('settings') as keyof typeof SettingsPages | null;
const roomPage = params.get('room') as keyof typeof RoomSettingsPage | null;
const dialog = params.get('dialog');

const me = '@me:example.org';
const roomId = '!room:example.org';
const backend = new MockBackend({ account: me, capabilities: ['mediaPrefetch', 'localSearch'] });

const summary = roomSummary({ roomId, name: 'Test room', joinRule: 'public', encrypted: true });
backend.keyed('rooms', {}, [summary]);
backend.value(
  'room',
  { roomId },
  roomDetails(summary, {
    version: '10',
    historyVisibility: 'shared',
    powerLevels: { users: { [me]: 100 } },
    ownPowerLevel: 100,
  })
);
const state: Record<string, RoomStateEvent['content']> = {
  'm.room.create': { room_version: '10' },
  'm.room.join_rules': { join_rule: 'public' },
  'm.room.history_visibility': { history_visibility: 'shared' },
  'm.room.power_levels': { users: { [me]: 100 } },
};
backend.onStream('roomState', (query, _account, b) =>
  b.keyed(
    'roomState',
    query,
    state[query.type]
      ? [{ stateKey: '', eventId: `$${query.type}`, sender: me, content: state[query.type] }]
      : []
  )
);
backend.onStream('accountData', (query, _account, b) => b.value('accountData', query, null));
backend.onStream('accountDataEvents', (query, _account, b) =>
  b.keyed('accountDataEvents', query, [])
);
backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
backend.value(
  'searchIndex',
  {},
  {
    roomsKnown: true,
    enabled: true,
    settled: true,
    rooms: [],
    stamp: { revision: 1, session: 'harness' },
    withheld: 0,
  }
);

const pool: PrefetchPool = { bytes: 0, budget: 1024 ** 3, items: 0 };
const prefetch: PrefetchState = {
  settings: {
    enabled: true,
    pictureStorage: 1024 ** 3,
    videos: true,
    videoLimit: 100 * 1024 ** 2,
    videoStorage: 1024 ** 3,
    networkLimit: 1024 ** 3,
    networkPeriod: 'day',
    largePublicRooms: false,
  },
  used: 0,
  thumbnails: pool,
  generated: pool,
  pictures: pool,
  videos: pool,
  makesThumbnails: false,
};
backend
  .handle('prefetch.state', () => prefetch)
  .handle('prefetch.roomChoice', (): RoomPrefetch => 'default')
  .handle('room.getState', () => [])
  .handle('profile.refresh', () => null)
  .handle('session.syncStalls', () => [])
  .handle('raw.request', async ({ method, path }) => {
    if (path.endsWith('/account/3pid')) {
      return { threepids: [{ medium: 'email', address: 'me@example.org' }] };
    }
    if (path.endsWith('/pushers')) return { pushers: [] };
    if (path.includes('/directory/list/room/')) return { visibility: 'public' };
    if (path.endsWith('/aliases')) return { aliases: ['#test:example.org'] };
    throw backend.unsupported(`raw.request ${method} ${path}`);
  });
exposeMockBackend(backend);

const store = createStore();
const kept = store.get(settingsAtom);
store.set(settingsAtom, {
  ...kept,
  useSystemTheme: true,
  developerTools: true,
  encryptedSearchIndex: true,
  imageCompression: {
    ...kept.imageCompression,
    enabled: true,
    categories: {
      ...kept.imageCompression.categories,
      lossy: { ...kept.imageCompression.categories.lossy, enabled: true, autoAboveMib: 10 },
    },
  },
});
store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });

document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);

const nothing = () => undefined;

/** The room's settings context, from its streams as its settings get it. */
function SettingsRoom({ children }: { children: ReactNode }) {
  const account = useAccount();
  const details = useStreamValue('room', { roomId }, account);
  const shown = useStreamItem('rooms', {}, account, roomId);
  if (!details || !shown) return null;
  return (
    <SettingsRoomProvider value={{ roomId, summary: shown, details }}>
      {children}
    </SettingsRoomProvider>
  );
}

function Shown() {
  if (settingsPage) {
    return (
      <SettingsModal requestClose={nothing}>
        <Settings initialPage={SettingsPages[settingsPage]} requestClose={nothing} />
      </SettingsModal>
    );
  }
  if (roomPage) {
    return (
      <SettingsRoom>
        <SettingsModal requestClose={nothing}>
          <RoomSettings initialPage={RoomSettingsPage[roomPage]} requestClose={nothing} />
        </SettingsModal>
      </SettingsRoom>
    );
  }
  if (dialog === 'poll') {
    return (
      <PollCreateDialog
        roomId={roomId}
        focus={{ t: 'live' }}
        showHidden={false}
        onClose={nothing}
      />
    );
  }
  return <JumpToTime roomId={roomId} onCancel={nothing} onSubmit={nothing} />;
}

createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend} media={fixtureMediaClient(me)}>
    <Provider store={store}>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ThemeContextProvider value={LightTheme}>
            <ClientConfigProvider value={{}}>
              <CapabilitiesProvider value={{}}>
                <MediaConfigProvider value={{}}>
                  <ScreenSizeProvider
                    value={params.has('mobile') ? ScreenSize.Mobile : ScreenSize.Desktop}
                  >
                    <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
                      <ClientInitStorageAtom>
                        <Shown />
                      </ClientInitStorageAtom>
                    </OverlayContainerProvider>
                  </ScreenSizeProvider>
                </MediaConfigProvider>
              </CapabilitiesProvider>
            </ClientConfigProvider>
          </ThemeContextProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </Provider>
  </MockBackendProvider>
);
