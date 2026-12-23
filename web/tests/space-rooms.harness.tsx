// The page of a space in the client's real window layout, with an invented
// space on the mock backend. The page's own query says how the space is:
// `admin=1`, `few=1`, `empty=1`, `more=200`, `accounts=1`, `rule=invite`, and
// `listing=hold` for a homeserver that does not answer yet, `version=11` for
// one that gives new rooms that version. The box "Create a room" opens in it,
// and from a stand-in for the start page at `#/home/start/`.
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import React, { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, getDefaultStore, useAtomValue } from 'jotai';
import {
  Box,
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
  Outlet,
  Route,
  RouterProvider,
  createHashRouter,
  createRoutesFromElements,
  useParams,
} from 'react-router-dom';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { AuthRouteThemeManager } from '../src/app/pages/ThemeManager';
import {
  Page,
  PageHeader,
  PageNav,
  PageNavContent,
  PageNavHeader,
  PageRoot,
} from '../src/app/components/page';
import { NavItem, NavItemContent, NavLink } from '../src/app/components/nav';
import { Sidebar, SidebarAvatar, SidebarItem } from '../src/app/components/sidebar';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { useBindAtoms } from '../src/app/state/hooks/useBindAtoms';
import { createBoxAtom, useOpenCreateBox } from '../src/app/state/createBox';
import { roomSettingsAtom } from '../src/app/state/roomSettings';
import { spaceSettingsAtom } from '../src/app/state/spaceSettings';
import { BrowseRooms, BrowseRoomsIcon } from '../src/app/features/space-rooms';
import { CreateBox, LeftOversOfRoom } from '../src/app/features/create';
import { MockBackendProvider, exposeMockBackend, fixtureMediaClient } from './support/mockBackend';
import { MIKA, SKY, SpaceWorld } from './support/spaceWorld';

document.body.classList.add(configClass, varsClass);
const params = new URLSearchParams(window.location.search);
const number = (name: string) => (params.has(name) ? Number(params.get(name)) : undefined);

const world = new SpaceWorld({
  admin: params.has('admin'),
  few: params.has('few'),
  empty: params.has('empty'),
  more: number('more'),
  accounts: number('accounts'),
  joinRule: params.get('rule') ?? undefined,
  version: params.get('version') ?? undefined,
});
world.listing = params.get('listing') ?? 'answer';
exposeMockBackend(world.backend);
const store = getDefaultStore();

function Rail() {
  return (
    <Sidebar>
      <SidebarItem active>
        <SidebarAvatar outlined>
          <Icon src={Icons.Space} />
        </SidebarAvatar>
      </SidebarItem>
    </Sidebar>
  );
}

function RoomList() {
  const { space = SKY } = useParams();
  return (
    <PageNav>
      <PageNavHeader>
        <Text size="H4">Night Sky</Text>
      </PageNavHeader>
      <PageNavContent>
        <NavItem variant="Background" radii="400" aria-selected>
          <NavLink to={`/${encodeURIComponent(space)}/lobby/`}>
            <NavItemContent>
              <Box as="span" alignItems="Center" gap="200">
                <Icon src={BrowseRoomsIcon} size="100" filled />
                <Text as="span" size="Inherit">
                  Browse Rooms
                </Text>
              </Box>
            </NavItemContent>
          </NavLink>
        </NavItem>
      </PageNavContent>
    </PageNav>
  );
}

/** Stands for an open room, to come back from. */
function Room() {
  const { room, space } = useParams();
  return (
    <Page data-testid="room">
      <PageHeader>
        <Text size="H4">{room ?? space}</Text>
      </PageHeader>
      <LeftOversOfRoom roomId={room ?? ''} />
    </Page>
  );
}

/** Stands for the start page: from here a room is made in no space. */
function Start() {
  const create = useOpenCreateBox();
  return (
    <Page data-testid="start">
      <PageHeader>
        <button type="button" onClick={() => create({ kind: 'room' })}>
          New room
        </button>
        <button type="button" onClick={() => create({ kind: 'room', voice: true })}>
          New voice room
        </button>
        <button type="button" onClick={() => create({ kind: 'space' })}>
          New space
        </button>
      </PageHeader>
    </Page>
  );
}

function SpacePage() {
  const { space = SKY } = useParams();
  return <BrowseRooms spaceId={space} />;
}

/** What the page asks other parts of the app to open, by name. */
function Asked() {
  const asked = {
    create: useAtomValue(createBoxAtom),
    roomSettings: useAtomValue(roomSettingsAtom),
    spaceSettings: useAtomValue(spaceSettingsAtom),
  };
  useLayoutEffect(() => {
    window.spacePage.asked = asked;
  });
  return null;
}

const router = createHashRouter(
  createRoutesFromElements(
    <Route
      element={
        <>
          <ClientLayout nav={<Rail />}>
            <Outlet />
          </ClientLayout>
          <CreateBox />
        </>
      }
    >
      <Route path="/home">
        <Route path="start" element={<Start />} />
        <Route path=":room" element={<Room />} />
      </Route>
      <Route
        path="/:space"
        element={
          <PageRoot nav={<RoomList />}>
            <Outlet />
          </PageRoot>
        }
      >
        <Route index element={<Room />} />
        <Route path="lobby" element={<SpacePage />} />
        <Route path=":room" element={<Room />} />
      </Route>
    </Route>
  )
);

function Harness() {
  useBindAtoms();
  const screen = useScreenSize();
  return (
    <ScreenSizeProvider value={screen}>
      <Asked />
      <RouterProvider router={router} />
    </ScreenSizeProvider>
  );
}

declare global {
  interface Window {
    spacePage: {
      world: SpaceWorld;
      asked: Record<string, { kind?: string; spaceId?: string; roomId?: string } | undefined>;
    };
  }
}
window.spacePage = { world, asked: {} };

if (!window.location.hash) window.location.hash = `#/${encodeURIComponent(SKY)}/lobby/`;
const portal = document.getElementById('portalContainer') ?? undefined;
createRoot(document.getElementById('root')!).render(
  <TooltipContainerProvider value={portal}>
    <PopOutContainerProvider value={portal}>
      <OverlayContainerProvider value={portal}>
        <Provider store={store}>
          <MockBackendProvider backend={world.backend} media={fixtureMediaClient(MIKA)}>
            <ClientInitStorageAtom>
              <AuthRouteThemeManager>
                <Harness />
              </AuthRouteThemeManager>
            </ClientInitStorageAtom>
          </MockBackendProvider>
        </Provider>
      </OverlayContainerProvider>
    </PopOutContainerProvider>
  </TooltipContainerProvider>
);
