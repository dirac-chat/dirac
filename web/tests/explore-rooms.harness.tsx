// Explore Rooms in the client's real window layout, beside the real Home
// list, with invented servers on the mock backend. The page's own query says
// how they are: `few=1` (rooms the own server lists), `accounts=2`,
// `old=1` (a homeserver that knows only the oldest address of a summary),
// `hold=1` (lists wait until the suite releases them).
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import {
  OverlayContainerProvider,
  PopOutContainerProvider,
  Text,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import {
  Outlet,
  Route,
  RouterProvider,
  createHashRouter,
  createRoutesFromElements,
  useParams,
} from 'react-router-dom';
import { Page, PageHeader, PageRoot } from '../src/app/components/page';
import { Sidebar } from '../src/app/components/sidebar';
import { ExploreRooms } from '../src/app/features/explore-rooms';
import { CallRetryContextProvider } from '../src/app/hooks/useCallEmbed';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { ClientRoomsNotificationPreferences } from '../src/app/pages/client/ClientRoomsNotificationPreferences';
import { Home } from '../src/app/pages/client/home';
import { HomeTab } from '../src/app/pages/client/sidebar/HomeTab';
import { CreateTab } from '../src/app/pages/client/sidebar/CreateTab';
import { EXPLORE_PATH, EXPLORE_SERVER_PATH, HOME_PATH, _ROOM_PATH } from '../src/app/pages/paths';
import { AuthRouteThemeManager } from '../src/app/pages/ThemeManager';
import { useBindAtoms } from '../src/app/state/hooks/useBindAtoms';
import { MockBackendProvider, exposeMockBackend, fixtureMediaClient } from './support/mockBackend';
import { CONFIG, ExploreWorld, ME } from './support/exploreWorld';

document.body.classList.add(configClass, varsClass);
const params = new URLSearchParams(window.location.search);
const number = (name: string) => (params.has(name) ? Number(params.get(name)) : undefined);
const world = new ExploreWorld({
  few: number('few'),
  accounts: number('accounts'),
  oldSummaries: params.has('old'),
});
world.hold = params.has('hold');
exposeMockBackend(world.backend);

/** Stands for what a row, or the Home list, opens. */
function Opened() {
  const { roomIdOrAlias, spaceIdOrAlias } = useParams();
  return (
    <Page data-testid="opened">
      <PageHeader>
        <Text size="H4">{roomIdOrAlias ?? spaceIdOrAlias ?? 'Home'}</Text>
      </PageHeader>
    </Page>
  );
}

const router = createHashRouter(
  createRoutesFromElements(
    <Route
      element={
        <ClientLayout
          nav={
            <Sidebar>
              <HomeTab />
              <CreateTab />
            </Sidebar>
          }
        >
          <Outlet />
        </ClientLayout>
      }
    >
      <Route
        element={
          <PageRoot nav={<Home />}>
            <Outlet />
          </PageRoot>
        }
      >
        <Route path={HOME_PATH}>
          <Route index element={<Opened />} />
          <Route path={_ROOM_PATH} element={<Opened />} />
        </Route>
        <Route path={EXPLORE_PATH} element={<ExploreRooms />} />
        <Route path={EXPLORE_SERVER_PATH} element={<ExploreRooms />} />
      </Route>
      <Route path="/:spaceIdOrAlias/" element={<Opened />} />
    </Route>
  )
);

// The rows of the Home list can start calls; none is started here.
const calls = { start: () => undefined, retry: () => undefined } as never;

function Harness() {
  useBindAtoms();
  const screen = useScreenSize();
  return (
    <ScreenSizeProvider value={screen}>
      <CallRetryContextProvider value={calls}>
        <RouterProvider router={router} />
      </CallRetryContextProvider>
    </ScreenSizeProvider>
  );
}

declare global {
  interface Window {
    exploreWorld: ExploreWorld;
  }
}
window.exploreWorld = world;

if (!window.location.hash) window.location.hash = '#/explore/';
const portal = document.getElementById('portalContainer') ?? undefined;
createRoot(document.getElementById('root')!).render(
  <TooltipContainerProvider value={portal}>
    <PopOutContainerProvider value={portal}>
      <OverlayContainerProvider value={portal}>
        <Provider>
          <ClientConfigProvider value={CONFIG}>
            <MockBackendProvider backend={world.backend} media={fixtureMediaClient(ME)}>
              <ClientInitStorageAtom>
                <AuthRouteThemeManager>
                  <ClientRoomsNotificationPreferences>
                    <Harness />
                  </ClientRoomsNotificationPreferences>
                </AuthRouteThemeManager>
              </ClientInitStorageAtom>
            </MockBackendProvider>
          </ClientConfigProvider>
        </Provider>
      </OverlayContainerProvider>
    </PopOutContainerProvider>
  </TooltipContainerProvider>
);
