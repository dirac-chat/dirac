import React from 'react';
import {
  Outlet,
  Route,
  createBrowserRouter,
  createHashRouter,
  createRoutesFromElements,
  redirect,
} from 'react-router-dom';

import { ClientConfig } from '../hooks/useClientConfig';
import { AuthLayout, Login, Register, ResetPassword } from './auth';
import {
  DIRECT_PATH,
  HOME_PATH,
  LOGIN_PATH,
  REGISTER_PATH,
  RESET_PASSWORD_PATH,
  SPACE_PATH,
  _ROOM_PATH,
} from './paths';
import { getAppPathFromHref, getHomePath, getLoginPath, getOriginBaseUrl } from './pathUtils';
import { ClientBindAtoms, ClientLayout, ClientRoot } from './client';
import { Home } from './client/home';
import { Direct } from './client/direct';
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
import { AppBackend, loggedInAccounts } from '../state/backend';
import { RoomPending } from './client/RoomPending';
import { ServerInfoLoader } from './auth/ServerInfoLoader';
import { LegacyAuthFlows } from './auth/LegacyAuthFlows';
import { PanelErrorBoundary, RouteErrorScreen } from '../components/error-boundary';

export const createRouter = (
  clientConfig: ClientConfig,
  screenSize: ScreenSize,
  backend: AppBackend
) => {
  const { hashRouter } = clientConfig;
  const mobile = screenSize === ScreenSize.Mobile;
  // The backend is running and its account list has arrived before the
  // router exists, so the guards can read it synchronously.
  const hasSession = () => loggedInAccounts(backend.accounts.all()).length > 0;

  const routes = createRoutesFromElements(
    <Route errorElement={<RouteErrorScreen />}>
      <Route
        index
        loader={() => {
          if (hasSession()) return redirect(getLastActivePath() ?? getHomePath());
          const afterLoginPath = getAppPathFromHref(getOriginBaseUrl(), window.location.href);
          if (afterLoginPath) setAfterLoginRedirectPath(afterLoginPath);
          return redirect(getLoginPath());
        }}
      />
      <Route
        loader={() => {
          if (hasSession()) {
            return redirect(getHomePath());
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
            <LegacyAuthFlows>
              <Register />
            </LegacyAuthFlows>
          }
        />
        <Route
          path={RESET_PASSWORD_PATH}
          element={
            <LegacyAuthFlows>
              <ResetPassword />
            </LegacyAuthFlows>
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
            return redirect(getLoginPath());
          }
          return null;
        }}
        element={
          <AuthRouteThemeManager>
            <ClientRoot>
              <ClientInitStorageAtom>
                <ClientBindAtoms>
                  <ClientRoomsNotificationPreferences>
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
                <MobileFriendlyPageNav path={HOME_PATH}>
                  <Home />
                </MobileFriendlyPageNav>
              }
            >
              <Outlet />
            </PageRoot>
          }
        >
          {mobile ? null : <Route index element={<WelcomePage />} />}
          <Route path={_ROOM_PATH} element={<RoomPending />} />
        </Route>
        <Route
          path={DIRECT_PATH}
          element={
            <PageRoot
              nav={
                <MobileFriendlyPageNav path={DIRECT_PATH}>
                  <Direct />
                </MobileFriendlyPageNav>
              }
            >
              <Outlet />
            </PageRoot>
          }
        >
          {mobile ? null : <Route index element={<WelcomePage />} />}
          <Route path={_ROOM_PATH} element={<RoomPending />} />
        </Route>
        <Route
          path={SPACE_PATH}
          element={
            <RouteSpaceProvider>
              <PageRoot
                nav={
                  <MobileFriendlyPageNav path={SPACE_PATH}>
                    <Space />
                  </MobileFriendlyPageNav>
                }
              >
                <Outlet />
              </PageRoot>
            </RouteSpaceProvider>
          }
        >
          {mobile ? null : <Route index element={<WelcomePage />} />}
          <Route path={_ROOM_PATH} element={<RoomPending />} />
        </Route>
        {/* Explore, create, inbox, the lobby, search and the room view itself
            return here as they move to the backend. */}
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
