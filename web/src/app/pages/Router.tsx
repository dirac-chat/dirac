import React, { Suspense } from 'react';
import {
  Outlet,
  Route,
  createBrowserRouter,
  createHashRouter,
  createRoutesFromElements,
  redirect as pushRedirect,
  replace as redirect,
} from 'react-router-dom';

import { getDefaultStore } from 'jotai';
import { createBoxAtom } from '../state/createBox';
import { ClientConfig } from '../hooks/useClientConfig';
import { AuthLayout, Login, Register, ResetPassword } from './auth';
import {
  CREATE_PATH,
  EXPLORE_PATH,
  EXPLORE_SERVER_PATH,
  HOME_PATH,
  LOGIN_PATH,
  REGISTER_PATH,
  RESET_PASSWORD_PATH,
  SPACE_PATH,
  _CREATE_PATH,
  _INVITES_PATH,
  _JOIN_PATH,
  _LOBBY_PATH,
  _NEW_CHAT_PATH,
  _NOTIFICATIONS_PATH,
  _ROOM_PATH,
  _SEARCH_PATH,
} from './paths';
import {
  getAppPathFromHref,
  getHomePath,
  getLoginPath,
  getOriginBaseUrl,
  getSpaceLobbyPath,
} from './pathUtils';
import { LEGACY_ROUTE_PATHS, toCurrentAppPath } from './pathCompat';
import { followAddress } from '../state/leftRoom';
import { EntryOwner, followForSwitch, switchState, switchedOwner } from '../state/accountSwitch';
import { ClientBindAtoms, ClientLayout, ClientRoot } from './client';
import { Home } from './client/home';
import { Invites, Notifications } from './client/inbox';
import { ExploreRooms } from '../features/explore-rooms';
import { SpacePage } from '../features/space-rooms';
import { CreateBox } from '../features/create';
import { NewChat } from '../features/new-chat';
import { StartPage } from '../features/start-page';
import { ClientCapabilities } from './client/ClientCapabilities';
import { ClientNonUIFeatures } from './client/ClientNonUIFeatures';
import { CallEmbedProvider, CallFrame } from '../components/CallEmbedProvider';
import { CallStatusRenderer } from './CallStatusRenderer';
import { IncomingCalls } from '../features/call/IncomingCalls';
import { SettingsLayer } from '../features/preferences/SettingsLayer';
import { PersonCardRenderer } from '../features/person-card';
import { OutboxManager } from '../features/outbox';
import { RestoreMovedTexts } from '../features/room/message/RestoreMovedTexts';
import { OwnPresence } from '../features/presence/OwnPresence';
import { RoomInFront } from '../features/presence/RoomInFront';
import { ShareTargetManager } from '../features/share/ShareTargetManager';
import { SearchModalRenderer } from '../features/search';
import { SignInVerification } from '../features/recovery/SignInVerification';
import { OldSearchIndex } from '../features/message-search/OldSearchIndex';
import { ConnectionStateBinder } from '../state/hooks/connectionState';
import { RouteSpaceProvider, Space } from './client/space';
import { setAfterLoginRedirectPath } from './afterLoginRedirectPath';
import { takeSsoReturnPath } from './auth/authHistory';
import { isStaleClientEntry } from './client/clientHistory';
import { adoptLegacyLastActivePath, getLastActivePath } from './lastActivePath';
import { SidebarNav } from './client/SidebarNav';
import { PageRoot } from '../components/page';
import { ScreenSize } from '../hooks/useScreenSize';
import { changeAddressUnderSurfaces } from '../hooks/useModalHistoryClose';
import { MobileFriendlyPageNav, MobileFriendlyClientNav } from './MobileFriendly';
import { ClientInitStorageAtom } from './client/ClientInitStorageAtom';
import { AuthRouteThemeManager, UnAuthRouteThemeManager } from './ThemeManager';
import { ClientRoomsNotificationPreferences } from './client/ClientRoomsNotificationPreferences';
import { AppBackend, loggedInAccounts, pickActiveAccount } from '../state/backend';
import { Room } from '../features/room';
import { ServerInfoLoader } from './auth/ServerInfoLoader';
import { AddAccount } from './auth/AddAccount';
import { captureSsoReturn } from './auth/ssoReturn';
import { MediaAutoLoadPrompt } from '../features/media-auto-load/MediaAutoLoadPrompt';
import { SyncJoinPrompt } from '../features/sync-across-devices/SyncJoinPrompt';
import {
  FeatureErrorBoundary,
  PanelErrorBoundary,
  RouteErrorScreen,
} from '../components/error-boundary';
import { LazyPartBoundary, lazyPart } from '../components/lazy-part';

const HomeSearch = lazyPart<object>(() =>
  import('./client/home/Search').then((module) => module.HomeSearch)
);
const SpaceSearch = lazyPart<object>(() =>
  import('./client/space/Search').then((module) => module.SpaceSearch)
);

/** The router the app was given last. */
let latestRouter: ReturnType<typeof createBrowserRouter> | undefined;

/**
 * The app's router. A window that grows or shrinks past a phone's or a
 * tablet's width gets a new one, and what was begun before still asks the old
 * one for its address (a notification clicked later, a room that is being
 * created): the old one passes that on, as nobody shows its pages any more.
 */
export const createRouter = (
  clientConfig: ClientConfig,
  screenSize: ScreenSize,
  backend: AppBackend
) => {
  const { hashRouter } = clientConfig;
  // A login token in the address leaves it before any route sees it.
  captureSsoReturn(hashRouter);
  let started = false;
  // An old address that now has another one (Direct and Inbox became parts of
  // Home) takes the place of its own history entry when the browser is
  // already on it: at the start, and on Back or Forward to an entry saved
  // before. A link followed inside the app arrives at the new address.
  let committedHref = window.location.href;
  let carriedOwner: EntryOwner | undefined;
  /** Whether the browser is on the entry that is being opened already. */
  const onItsEntry = () => !started || window.location.href !== committedHref;
  // An index page that only leads on to another does the same: Back would
  // come to it again and again, and be led on each time. Followed inside the
  // app, the page it leads to takes the place of the navigation: replacing
  // would erase the entry of the page before it.
  const leadOn = (path: string) => {
    if (!onItsEntry()) return pushRedirect(path);
    carriedOwner = switchedOwner(window.history.state);
    return redirect(path);
  };
  const appBase = hashRouter?.enabled ? hashRouter.basename : import.meta.env.BASE_URL;
  // The fragment of the address being opened, which never reaches the
  // request. A navigation inside the app carries it in its location; one the
  // browser made (the start, Back) shows it in its address, after the path's
  // own `#` in a hash router.
  let routerRef: ReturnType<typeof createBrowserRouter> | undefined;
  const aliasFragment = (arrived: boolean): string => {
    if (!arrived) return routerRef?.state.navigation.location?.hash ?? '';
    if (!hashRouter?.enabled) return window.location.hash;
    const inner = window.location.hash.slice(1).indexOf('#');
    return inner === -1 ? '' : window.location.hash.slice(inner + 1);
  };

  /** A path of the router without what comes before the app's own. */
  const ownPath = (pathname: string): string => {
    const base = (appBase ?? '/').replace(/\/+$/, '');
    return base && pathname.toLowerCase().startsWith(base.toLowerCase())
      ? pathname.slice(base.length)
      : pathname;
  };

  const aliasLoader = ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    const pathname = ownPath(url.pathname);
    const arrived = onItsEntry();
    // The entry the browser is on belongs to an account; the one the
    // redirect puts in its place belongs to the same one.
    if (arrived) carriedOwner = switchedOwner(window.history.state);
    const path = `${pathname || '/'}${url.search}${aliasFragment(arrived)}`;
    const target = toCurrentAppPath(path);
    // Only old addresses reach this loader, and each has a new one; never
    // send an address to itself.
    const to = target === path ? getHomePath() : target;
    return arrived ? redirect(to) : pushRedirect(to);
  };
  // The backend is running and its account list has arrived before the
  // router exists, so the guards can read it synchronously.
  const activeAccount = () => pickActiveAccount(backend.accounts.all(), backend.lastActive);
  const hasSession = () => activeAccount() !== undefined;

  // The addresses that create something open the box over what is open; the
  // start page is under it when the app starts on one.
  const createLoader = (kind: 'room' | 'space') => () => {
    if (!hasSession()) return null;
    getDefaultStore().set(createBoxAtom, { kind });
    const at = started ? routerRef?.state.location : undefined;
    carriedOwner = switchedOwner(window.history.state);
    return redirect(at ? `${ownPath(at.pathname)}${at.search}${at.hash}` : getHomePath());
  };
  const mobile = screenSize === ScreenSize.Mobile;

  const routes = createRoutesFromElements(
    <Route errorElement={<RouteErrorScreen />}>
      <Route
        index
        loader={() => {
          const active = activeAccount();
          if (active) {
            if (loggedInAccounts(backend.accounts.all()).length === 1) {
              adoptLegacyLastActivePath(active.account);
            }
            return redirect(getLastActivePath(active.account, active.signIn) ?? getHomePath());
          }
          const afterLoginPath = getAppPathFromHref(getOriginBaseUrl(), window.location.href);
          if (afterLoginPath && !isStaleClientEntry()) setAfterLoginRedirectPath(afterLoginPath);
          return redirect(getLoginPath());
        }}
      />
      <Route
        loader={() => {
          if (hasSession()) {
            return redirect(takeSsoReturnPath() ?? getHomePath());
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
            if (afterLoginPath && !isStaleClientEntry()) setAfterLoginRedirectPath(afterLoginPath);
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
                          over={<SettingsLayer />}
                          call={<CallFrame />}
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
                      <FeatureErrorBoundary label="Sign-in verification">
                        <SignInVerification />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Search index">
                        <OldSearchIndex />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Message sending">
                        <OutboxManager />
                        <RestoreMovedTexts />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Presence">
                        <OwnPresence />
                      </FeatureErrorBoundary>
                      <FeatureErrorBoundary label="Other devices' notifications">
                        <RoomInFront />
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
                      <FeatureErrorBoundary label="Creating a room or space">
                        <CreateBox />
                      </FeatureErrorBoundary>
                      <PersonCardRenderer />
                    </ClientCapabilities>
                  </ClientRoomsNotificationPreferences>
                </ClientBindAtoms>
              </ClientInitStorageAtom>
            </ClientRoot>
            <AddAccount />
          </AuthRouteThemeManager>
        }
      >
        {/* Explore Rooms has the Home list beside it: one element for both, so
            that the list stays as it is on the way there and back. */}
        <Route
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
          <Route path={HOME_PATH}>
            {mobile ? null : <Route index element={<StartPage />} />}
            <Route path={_CREATE_PATH} loader={createLoader('room')} element={null} />
            <Route
              path={_SEARCH_PATH}
              element={
                <LazyPartBoundary label="Search" show="message">
                  <Suspense fallback={null}>
                    <HomeSearch />
                  </Suspense>
                </LazyPartBoundary>
              }
            />
            <Route path={_JOIN_PATH} loader={aliasLoader} element={null} />
            <Route path={_NOTIFICATIONS_PATH} element={<Notifications />} />
            <Route path={_INVITES_PATH} element={<Invites />} />
            <Route path={_NEW_CHAT_PATH} element={<NewChat />} />
            <Route path={_ROOM_PATH} element={<Room scope="home" />} />
          </Route>
          <Route path={EXPLORE_PATH} element={<ExploreRooms />} />
          <Route path={EXPLORE_SERVER_PATH} element={<ExploreRooms />} />
        </Route>
        {/* Direct and Inbox are parts of Home; their old addresses lead there. */}
        {LEGACY_ROUTE_PATHS.map((path) => (
          <Route key={path} path={path} loader={aliasLoader} element={null} />
        ))}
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
                  return leadOn(getSpaceLobbyPath(spaceIdOrAlias));
                }
                return null;
              }}
              element={null}
            />
          )}
          <Route path={_LOBBY_PATH} element={<SpacePage />} />
          <Route
            path={_SEARCH_PATH}
            element={
              <LazyPartBoundary label="Search" show="message">
                <Suspense fallback={null}>
                  <SpaceSearch />
                </Suspense>
              </LazyPartBoundary>
            }
          />
          <Route path={_ROOM_PATH} element={<Room scope="space" />} />
        </Route>
        <Route path={CREATE_PATH} loader={createLoader('space')} element={null} />
      </Route>
      <Route path="/*" element={<p>Page not found</p>} />
    </Route>
  );

  const router = hashRouter?.enabled
    ? createHashRouter(routes, { basename: hashRouter.basename })
    : createBrowserRouter(routes, {
        basename: import.meta.env.BASE_URL,
      });
  // Every address changed in the app comes through here.
  router.navigate = changeAddressUnderSurfaces(
    router.navigate as Parameters<typeof changeAddressUnderSurfaces>[0]
  ) as typeof router.navigate;
  if (latestRouter) {
    latestRouter.navigate = ((...args: Parameters<typeof router.navigate>) =>
      router.navigate(...args)) as typeof router.navigate;
  }
  latestRouter = router;
  started = router.state.initialized;
  routerRef = router;
  followAddress(router);
  followForSwitch(router);
  router.subscribe((state) => {
    if (state.initialized) started = true;
    // Only a settled navigation: on Back the browser shows the old entry's
    // address before the router starts loading it.
    if (state.navigation.state !== 'idle') return;
    committedHref = window.location.href;
    // Before the client reads whose entry this is.
    if (carriedOwner) {
      const entry = (window.history.state ?? {}) as Record<string, unknown>;
      if (!switchedOwner(entry)) {
        window.history.replaceState(
          { ...entry, ...switchState(carriedOwner.account, carriedOwner.signIn) },
          ''
        );
      }
      carriedOwner = undefined;
    }
  });
  return router;
};
