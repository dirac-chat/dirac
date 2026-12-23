// The settings in the client's real window layout, over a page that stands for
// a room, with invented accounts on the mock backend. The address says what
// shows (`#/home/!room:example.org?settings=appearance`), and the page's own
// query who and where: `accounts=1` for one account instead of three,
// `app=android` for that app, `host=desktop` or `host=server` for a page
// those serve (`preferences.html`).
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, getDefaultStore } from 'jotai';
import {
  Icon,
  Icons,
  OverlayContainerProvider,
  PopOutContainerProvider,
  Text,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import {
  Link,
  Outlet,
  Route,
  RouterProvider,
  createHashRouter,
  createRoutesFromElements,
} from 'react-router-dom';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { AuthRouteThemeManager } from '../src/app/pages/ThemeManager';
import { Page, PageHeader, PageNav, PageNavHeader, PageRoot } from '../src/app/components/page';
import { Sidebar, SidebarAvatar, SidebarItem } from '../src/app/components/sidebar';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { SettingsLayer } from '../src/app/features/preferences/SettingsLayer';
import { Platform, PlatformProvider } from '../src/app/features/preferences/platform';
import {
  useSettingsAddress,
  useSettingsPlace,
} from '../src/app/features/preferences/useSettingsPlace';
import { settingsAtom } from '../src/app/state/settings';
import { pageCovered } from '../src/app/utils/pageCover';
import type { AccountSummary, PrefetchState } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import mika from './fixtures/portraits/mika.svg';
import owl from './fixtures/portraits/owl.svg';
import studio from './fixtures/portraits/studio.svg';

document.body.classList.add(configClass, varsClass);
const params = new URLSearchParams(window.location.search);

const MIKA = '@mika:harbor.example';
const account = (
  id: string,
  displayName: string,
  avatarUrl: string,
  order: number
): AccountSummary => ({
  account: id,
  slot: `slot-${order}`,
  signIn: `sign-in-${order}`,
  phase: 'ready',
  userId: id,
  deviceId: 'DESK',
  homeserver: `https://${id.split(':')[1]}`,
  displayName,
  avatarUrl,
  order,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
});
const ACCOUNTS = [
  account('@m.arai:lumen.example', 'Mika · Lumen Studio', studio, 1),
  account(MIKA, 'Mika Arai', mika, 0),
  account('@nightowl:sky.example', 'nightowl', owl, 2),
];

const backend = new MockBackend({ account: MIKA, capabilities: ['mediaPrefetch'] });
exposeMockBackend(backend);
backend
  .fixture('accounts', {}, null)!
  .reset(params.get('accounts') === '1' ? [ACCOUNTS[1]] : ACCOUNTS);

const GIB = 1024 ** 3;
const pool = (bytes: number, budget: number, items: number) => ({ bytes, budget, items });
const prefetch: PrefetchState = {
  settings: {
    enabled: true,
    pictureStorage: 2 * GIB,
    videos: false,
    videoLimit: GIB / 10,
    videoStorage: GIB,
    networkPeriod: 'month',
    largePublicRooms: false,
  },
  used: GIB / 4,
  thumbnails: pool(148e6, GIB, 5200),
  generated: pool(0, GIB, 0),
  pictures: pool(1.29e9, 2 * GIB, 830),
  videos: pool(0, GIB, 0),
  makesThumbnails: true,
};
backend.handle('prefetch.state', () => ({ ...prefetch, settings: { ...prefetch.settings } }));
backend.handle('prefetch.setSettings', (next) => {
  prefetch.settings = next;
  return null;
});

function Rail() {
  const { open, close } = useSettingsPlace();
  const shown = useSettingsAddress() !== undefined;
  return (
    <Sidebar>
      <SidebarItem
        active={shown}
        as="button"
        type="button"
        aria-label="Settings"
        onClick={() => (shown ? close() : open())}
      >
        <SidebarAvatar outlined>
          <Icon src={Icons.Setting} filled={shown} />
        </SidebarAvatar>
      </SidebarItem>
      <SidebarItem active={!shown}>
        <SidebarAvatar as={Link} to="/home/!room:harbor.example" outlined aria-label="Home">
          <Icon src={Icons.Home} />
        </SidebarAvatar>
      </SidebarItem>
    </Sidebar>
  );
}

/** Stands for the open room: what it holds has to be there after the settings. */
function Room() {
  return (
    <Page data-testid="room">
      <PageHeader>
        <Text size="H4">Astrophotography</Text>
      </PageHeader>
      <div data-testid="room-scroll" style={{ flex: '1 1 0', overflowY: 'auto', padding: 16 }}>
        {Array.from({ length: 60 }, (_, index) => (
          <Text key={index} style={{ padding: 8 }}>
            Message {index + 1}
          </Text>
        ))}
      </div>
      <textarea aria-label="Message" style={{ height: 48, padding: 12 }} />
    </Page>
  );
}

function RoomList() {
  return (
    <PageNav size="400">
      <PageNavHeader>
        <Text size="H4">Night Sky</Text>
      </PageNavHeader>
    </PageNav>
  );
}

const router = createHashRouter(
  createRoutesFromElements(
    <Route
      element={
        <ClientLayout nav={<Rail />} over={<SettingsLayer />}>
          <Outlet />
        </ClientLayout>
      }
    >
      <Route
        path="/home"
        element={
          <PageRoot nav={<RoomList />}>
            <Outlet />
          </PageRoot>
        }
      >
        <Route path=":room" element={<Room />} />
      </Route>
    </Route>
  )
);

function Harness() {
  const screen = useScreenSize();
  return (
    <ScreenSizeProvider value={screen}>
      <RouterProvider router={router} />
    </ScreenSizeProvider>
  );
}

const store = getDefaultStore();

declare global {
  interface Window {
    preferences: {
      /** Today's settings, as this device keeps them. */
      settings: () => ReturnType<typeof store.get<import('../src/app/state/settings').Settings>>;
      covered: () => boolean;
      /** Opens the settings as another part of the client does. */
      prefetch: () => PrefetchState;
    };
  }
}
window.preferences = {
  settings: () => store.get(settingsAtom),
  covered: pageCovered,
  prefetch: () => prefetch,
};

if (!window.location.hash) window.location.hash = '#/home/!room:harbor.example';
const portal = document.getElementById('portalContainer') ?? undefined;
createRoot(document.getElementById('root')!).render(
  <TooltipContainerProvider value={portal}>
    <PopOutContainerProvider value={portal}>
      <OverlayContainerProvider value={portal}>
        <Provider store={store}>
          <MockBackendProvider backend={backend} media={fixtureMediaClient(MIKA)}>
            <PlatformProvider value={(params.get('app') as Platform) ?? undefined}>
              <AuthRouteThemeManager>
                <Harness />
              </AuthRouteThemeManager>
            </PlatformProvider>
          </MockBackendProvider>
        </Provider>
      </OverlayContainerProvider>
    </PopOutContainerProvider>
  </TooltipContainerProvider>
);
