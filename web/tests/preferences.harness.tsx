// The settings in the client's real window layout, over a page that stands for
// a room, with invented accounts on the mock backend. The address says what
// shows (`#/home/!room:example.org?settings=appearance`), and the page's own
// query who and where: `accounts=1` for one account instead of three,
// `app=android` for that app's look, `host=desktop`, `host=server` or
// `host=android` for a page those serve, `host=window` for the desktop app's
// own window (`preferences.html`).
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
import { PersonCardRenderer } from '../src/app/features/person-card';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { AuthRouteThemeManager } from '../src/app/pages/ThemeManager';
import { Page, PageHeader, PageNav, PageNavHeader, PageRoot } from '../src/app/components/page';
import { Sidebar, SidebarAvatar, SidebarItem } from '../src/app/components/sidebar';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { SettingsNews } from '../src/app/features/preferences/SettingsNews';
import { SettingsLayer } from '../src/app/features/preferences/SettingsLayer';
import { Platform, PlatformProvider } from '../src/app/features/preferences/platform';
import {
  type SettingsPlaceControl,
  useSettingsAddress,
  useSettingsPlace,
} from '../src/app/features/preferences/useSettingsPlace';
import { MessageKeysProvider } from '../src/app/features/recovery/MessageKeysProvider';
import { ReadFailureToasts } from '../src/app/features/room/NoticeToasts';
import { notifierSettingsKeptAtom } from '../src/app/state/notifierSettingsKept';
import { settings } from '../src/app/state/preferences';
import { linkSettings } from '../src/app/state/preferences/link';
import { getSettings } from '../src/app/state/settings';
import { pageCovered } from '../src/app/utils/pageCover';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { AccountProvider } from '../src/backend/hooks';
import type { JsonValue, PrefetchState } from '../src/backend/protocol.gen';
import { MockBackendProvider, exposeMockBackend } from './support/mockBackend';
import { inventedMedia, mediaAsked } from './support/inventedMedia';
import { MIKA, SettingsWorld } from './support/settingsWorld';

document.body.classList.add(configClass, varsClass);
const params = new URLSearchParams(window.location.search);

const world = new SettingsWorld(params.get('accounts') !== '1');
const { backend } = world;
exposeMockBackend(backend);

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
      <SidebarItem as={Link} active={!shown} to="/home/!room:harbor.example" aria-label="Home">
        <SidebarAvatar outlined>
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

/** What of the settings was drawn last while they showed, and acts later. */
function Late() {
  window.preferences.late = useSettingsPlace();
  return null;
}
function WhileShown() {
  return useSettingsAddress() && <Late />;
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
        <>
          <ClientLayout nav={<Rail />} over={<SettingsLayer />}>
            <Outlet />
          </ClientLayout>
          <PersonCardRenderer />
          <SettingsNews />
          <WhileShown />
        </>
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
// What the accounts have already; then the settings follow them, where the
// page has that on.
Object.entries(window.keptAtStart ?? {}).forEach(([id, values]) => world.kept.write(id, values));
linkSettings(backend.app);

const media = inventedMedia(MIKA);

declare global {
  interface Window {
    /** What the accounts keep of the settings before the page starts. */
    keptAtStart?: Record<string, Record<string, JsonValue>>;
    preferences: {
      /** What a setting is here, whoever keeps it. */
      get: typeof settings.get;
      /** Today's settings, as this device keeps them. */
      settings: () => ReturnType<typeof getSettings>;
      covered: () => boolean;
      /** Whether Android kept the choices for its notifications. */
      notifierKept: (kept: boolean) => void;
      prefetch: () => PrefetchState;
      /** What was asked of the homeserver's media. */
      mediaAsked: string[];
      /** What the accounts' homeservers hold. */
      world: SettingsWorld;
      /** The way through the settings, as a part of them had it that is gone now. */
      late?: SettingsPlaceControl;
    };
  }
}
window.preferences = {
  get: (name, account) => settings.get(name, account),
  settings: getSettings,
  covered: pageCovered,
  notifierKept: (kept) => store.set(notifierSettingsKeptAtom, kept),
  prefetch: () => prefetch,
  mediaAsked,
  world,
};

if (!window.location.hash) window.location.hash = '#/home/!room:harbor.example';
const portal = document.getElementById('portalContainer') ?? undefined;
createRoot(document.getElementById('root')!).render(
  <TooltipContainerProvider value={portal}>
    <PopOutContainerProvider value={portal}>
      <OverlayContainerProvider value={portal}>
        <Provider store={store}>
          <MockBackendProvider backend={backend} media={media}>
            <AccountProvider account={backend.account} signIn={world.signIn}>
              <PlatformProvider value={(params.get('app') as Platform) ?? undefined}>
                <ClientInitStorageAtom>
                  <AuthRouteThemeManager>
                    <MessageKeysProvider>
                      <ReadFailureToasts>
                        <Harness />
                      </ReadFailureToasts>
                    </MessageKeysProvider>
                  </AuthRouteThemeManager>
                </ClientInitStorageAtom>
              </PlatformProvider>
            </AccountProvider>
          </MockBackendProvider>
        </Provider>
      </OverlayContainerProvider>
    </PopOutContainerProvider>
  </TooltipContainerProvider>
);
