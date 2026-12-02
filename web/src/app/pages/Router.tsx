import React from 'react';
import {
  Outlet,
  Route,
  createBrowserRouter,
  createHashRouter,
  createRoutesFromElements,
  replace,
} from 'react-router-dom';

import { ClientConfig } from '../hooks/useClientConfig';
import { AuthLayout, Login, Register, ResetPassword } from './auth';
import {
  CREATE_PATH,
  DIRECT_PATH,
  EXPLORE_PATH,
  HOME_PATH,
  INBOX_PATH,
  LOGIN_PATH,
  REGISTER_PATH,
  RESET_PASSWORD_PATH,
  SPACE_PATH,
  _CREATE_PATH,
  _FEATURED_PATH,
  _INVITES_PATH,
  _LOBBY_PATH,
  _NOTIFICATIONS_PATH,
  _ROOM_PATH,
  _SEARCH_PATH,
  _SERVER_PATH,
} from './paths';
import {
  getAppPathFromHref,
  getExploreFeaturedPath,
  getHomePath,
  getInboxNotificationsPath,
  getLoginPath,
  getOriginBaseUrl,
  getSpaceLobbyPath,
} from './pathUtils';
import { ClientBindAtoms, ClientLayout, ClientRoot } from './client';
import { Home } from './client/home';
import { HomeCreateRoom } from './client/home/CreateRoom';
import { HomeSearch } from './client/home/Search';
import { SpaceSearch } from './client/space/Search';
import { Direct, DirectCreate } from './client/direct';
import { Create } from './client/create';
import { Inbox, Invites, Notifications } from './client/inbox';
import { Explore, FeaturedRooms, PublicRooms } from './client/explore';
import { Lobby } from '../features/lobby';
import { ClientCapabilities } from './client/ClientCapabilities';
import { ClientNonUIFeatures } from './client/ClientNonUIFeatures';
import { CallEmbedProvider } from '../components/CallEmbedProvider';
import { CallStatusRenderer } from './CallStatusRenderer';
import { IncomingCalls } from '../features/call/IncomingCalls';
import { CreateRoomModalRenderer } from '../features/create-room';
import { UserRoomProfileRenderer } from '../components/UserRoomProfileRenderer';
import { RoomSettingsRenderer } from '../features/room-settings';
import { SpaceSettingsRenderer } from '../features/space-settings';
import { OutboxManager } from '../features/outbox';
import { OwnPresence } from '../features/presence/OwnPresence';
import { ShareTargetManager } from '../features/share/ShareTargetManager';
import { SearchModalRenderer } from '../features/search';
import { DeviceVerification } from '../features/verification/DeviceVerification';
import { OldSearchIndex } from '../features/message-search/OldSearchIndex';
import { ConnectionStateBinder } from '../state/hooks/connectionState';
import { CreateSpaceModalRenderer } from '../features/create-space';
import { RouteSpaceProvider, Space } from './client/space';
import { setAfterLoginRedirectPath } from './afterLoginRedirectPath';
import { getLastActivePath } from './lastActivePath';
import { WelcomePage } from './client/WelcomePage';
import { SidebarNav } from './client/SidebarNav';
import { PageRoot } from '../components/page';
import { ScreenSize } from '../hooks/useScreenSize';
import { MobileFriendlyPageNav, MobileFriendlyClientNav } from './MobileFriendly';
import { ClientInitStorageAtom } from './client/ClientInitStorageAtom';
import { AuthRouteThemeManager, UnAuthRouteThemeManager } from './ThemeManager';
import { ClientRoomsNotificationPreferences } from './client/ClientRoomsNotificationPreferences';
import { AppBackend, pickActiveAccount } from '../state/backend';
import { Room } from '../features/room';
import { ServerInfoLoader } from './auth/ServerInfoLoader';
import { MediaAutoLoadPrompt } from '../features/media-auto-load/MediaAutoLoadPrompt';
import { SyncJoinPrompt } from '../features/sync-across-devices/SyncJoinPrompt';
import {
  FeatureErrorBoundary,
  PanelErrorBoundary,
  RouteErrorScreen,
} from '../components/error-boundary';

export const createRouter = (
  clientConfig: ClientConfig,
  screenSize: ScreenSize,
  backend: AppBackend
) => {
  const { hashRouter } = clientConfig;
  const mobile = screenSize === ScreenSize.Mobile;
  // The backend is running and its account list has arrived before the
  // router exists, so the guards can read it synchronously.
  const activeAccount = () => pickActiveAccount(backend.accounts.all(), backend.lastActive);
  const hasSession = () => activeAccount() !== undefined;

  const routes = createRoutesFromElements(
    <Route errorElement={<RouteErrorScreen />}>
      <Route
        index
        loader={() => {
          // Each guard below takes the place of the page it turns away from,
          // in the history too: a page Back reaches that only sends the user
          // on would keep Back from ever leaving the app.
          const active = activeAccount();
          if (active) return replace(getLastActivePath(active.account) ?? getHomePath());
          const afterLoginPath = getAppPathFromHref(getOriginBaseUrl(), window.location.href);
          if (afterLoginPath) setAfterLoginRedirectPath(afterLoginPath);
          return replace(getLoginPath());
        }}
      />
      <Route
        loader={() => {
          if (hasSession()) {
            return replace(getHomePath());
          }

          return null;
        }}
        element={
          <>
            <AuthLayout />
            <UnAuthRouteThemeManager />
          </>
        }
      >
        <Route
          path={LOGIN_PATH}
          element={
            <ServerInfoLoader>
              <Login />
            </ServerInfoLoader>
          }
        />
        <Route
          path={REGISTER_PATH}
          element={
            <ServerInfoLoader>
              <Register />
            </ServerInfoLoader>
          }
        />
        <Route
          path={RESET_PASSWORD_PATH}
          element={
            <ServerInfoLoader>
              <ResetPassword />
            </ServerInfoLoader>
          }
        />
      </Route>

      <Route
        loader={() => {
          if (!hasSession()) {
            const afterLoginPath = getAppPathFromHref(
              getOriginBaseUrl(hashRouter),
              window.location.href
            );
            if (afterLoginPath) setAfterLoginRedirectPath(afterLoginPath);
            return replace(getLoginPath());
          }
          return null;
        }}
        element={
          <AuthRouteThemeManager>
            <ClientRoot>
              <ClientInitStorageAtom>
                <ClientBindAtoms>
                  <ClientRoomsNotificationPreferences>
                    <ClientCapabilities>
                      <ConnectionStateBinder />
                      <CallEmbedProvider>
                        <ClientLayout
                          nav={
                            <MobileFriendlyClientNav>
                              <PanelErrorBoundary label="Sidebar" variant="icon">
                                <SidebarNav />
                              </PanelErrorBoundary>
                            </MobileFriendlyClientNav>
                          }
                        >
                          <PanelErrorBoundary label="This page">
                            <Outlet />
                          </PanelErrorBoundary>
                        </ClientLayout>
                        <FeatureErrorBoundary label="Call status">
                          <CallStatusRenderer />
                        </FeatureErrorBoundary>
                        <FeatureErrorBoundary label="Incoming calls">
                          <IncomingCalls />
                        </FeatureErrorBoundary>
                      </CallEmbedProvider>
                      {/* Each client feature gets its own boundary, so one that
                          crashes can't take the rest of the client down with it. */}
                      <FeatureErrorBoundary label="Notifications">
                        <ClientNonUIFeatures />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Device verification">
                        <DeviceVerification />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Search index">
                        <OldSearchIndex />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Message sending">
                        <OutboxManager />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Presence">
                        <OwnPresence />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Search">
                        <SearchModalRenderer />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Sharing">
                        <ShareTargetManager />
                      </FeatureErrorBoundary>
                      {/* Client-level, not per-room: the media auto-load
                          question has to be asked before the first room is
                          opened, and it is not about any one room. */}
                      <FeatureErrorBoundary label="Media auto-load prompt">
                        <MediaAutoLoadPrompt />
                      </FeatureErrorBoundary>
                      {/* Same chain: yields while the question above is up, and
                          the encrypted link-preview prompt yields to it. */}
                      <FeatureErrorBoundary label="Sync prompt">
                        <SyncJoinPrompt />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Create room">
                        <CreateRoomModalRenderer />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Create space">
                        <CreateSpaceModalRenderer />
                      </FeatureErrorBoundary>
                      <UserRoomProfileRenderer />
                      <FeatureErrorBoundary label="Room settings">
                        <RoomSettingsRenderer />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Space settings">
                        <SpaceSettingsRenderer />
                      </FeatureErrorBoundary>
                    </ClientCapabilities>
                  </ClientRoomsNotificationPreferences>
                </ClientBindAtoms>
              </ClientInitStorageAtom>
            </ClientRoot>
          </AuthRouteThemeManager>
        }
      >
        <Route
          path={HOME_PATH}
          element={
            <PageRoot
              nav={
                <MobileFriendlyPageNav>
                  <Home />
                </MobileFriendlyPageNav>
              }
            >
              <Outlet />
            </PageRoot>
          }
        >
          {mobile ? null : <Route index element={<WelcomePage />} />}
          <Route path={_CREATE_PATH} element={<HomeCreateRoom />} />
          <Route path={_SEARCH_PATH} element={<HomeSearch />} />
          <Route path={_ROOM_PATH} element={<Room scope="home" />} />
        </Route>
        <Route
          path={DIRECT_PATH}
          element={
            <PageRoot
              nav={
                <MobileFriendlyPageNav>
                  <Direct />
                </MobileFriendlyPageNav>
              }
            >
              <Outlet />
            </PageRoot>
          }
        >
          {mobile ? null : <Route index element={<WelcomePage />} />}
          <Route path={_CREATE_PATH} element={<DirectCreate />} />
          <Route path={_ROOM_PATH} element={<Room scope="direct" />} />
        </Route>
        <Route
          path={SPACE_PATH}
          element={
            <RouteSpaceProvider>
              <PageRoot
                nav={
                  <MobileFriendlyPageNav>
                    <Space />
                  </MobileFriendlyPageNav>
                }
              >
                <Outlet />
              </PageRoot>
            </RouteSpaceProvider>
          }
        >
          {mobile ? null : (
            <Route
              index
              loader={({ params }) => {
                const { spaceIdOrAlias } = params;
                if (spaceIdOrAlias) {
                  return replace(getSpaceLobbyPath(spaceIdOrAlias));
                }
                return null;
              }}
              element={<WelcomePage />}
            />
          )}
          <Route path={_LOBBY_PATH} element={<Lobby />} />
          <Route path={_SEARCH_PATH} element={<SpaceSearch />} />
          <Route path={_ROOM_PATH} element={<Room scope="space" />} />
        </Route>
        <Route path={CREATE_PATH} element={<Create />} />
        <Route
          path={INBOX_PATH}
          element={
            <PageRoot
              nav={
                <MobileFriendlyPageNav>
                  <Inbox />
                </MobileFriendlyPageNav>
              }
            >
              <Outlet />
            </PageRoot>
          }
        >
          {mobile ? null : (
            <Route
              index
              loader={() => replace(getInboxNotificationsPath())}
              element={<WelcomePage />}
            />
          )}
          <Route path={_NOTIFICATIONS_PATH} element={<Notifications />} />
          <Route path={_INVITES_PATH} element={<Invites />} />
        </Route>
        <Route
          path={EXPLORE_PATH}
          element={
            <PageRoot
              nav={
                <MobileFriendlyPageNav>
                  <Explore />
                </MobileFriendlyPageNav>
              }
            >
              <Outlet />
            </PageRoot>
          }
        >
          {mobile ? null : (
            <Route
              index
              loader={() => replace(getExploreFeaturedPath())}
              element={<WelcomePage />}
            />
          )}
          <Route path={_FEATURED_PATH} element={<FeaturedRooms />} />
          <Route path={_SERVER_PATH} element={<PublicRooms />} />
        </Route>
      </Route>
      <Route path="/*" element={<p>Page not found</p>} />
    </Route>
  );

  if (hashRouter?.enabled) {
    return createHashRouter(routes, { basename: hashRouter.basename });
  }
  return createBrowserRouter(routes, {
    basename: import.meta.env.BASE_URL,
  });
};
