import React from 'react';
import {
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
import { EntryOwner, switchState, switchedOwner } from '../state/accountSwitch';
import { setAfterLoginRedirectPath } from './afterLoginRedirectPath';
import { takeSsoReturnPath } from './auth/authHistory';
import { isStaleClientEntry } from './client/clientHistory';
import { adoptLegacyLastActivePath, getLastActivePath } from './lastActivePath';
import { ScreenSize } from '../hooks/useScreenSize';
import { changeAddressUnderSurfaces } from '../hooks/useModalHistoryClose';
import { UnAuthRouteThemeManager } from './ThemeManager';
import { AppBackend, loggedInAccounts, pickActiveAccount } from '../state/backend';
import { ServerInfoLoader } from './auth/ServerInfoLoader';
import { captureSsoReturn } from './auth/ssoReturn';
import { RouteErrorScreen } from '../components/error-boundary';
import { LazyPartBoundary, lazyPlace } from '../components/lazy-part';
import { loadSignedInForPage, signedInPage } from './signedIn';
import { ConfigConfigLoading } from './ConfigConfig';

const SignedInClient = signedInPage('SignedInClient');
const HomePages = signedInPage('HomePages');
const SpacePages = signedInPage('SpacePages');
const StartPage = signedInPage('StartPage');
const Notifications = signedInPage('Notifications');
const Invites = signedInPage('Invites');
const NewChat = signedInPage('NewChat');
const Room = signedInPage('Room');
const SpacePage = signedInPage('SpacePage');
const ExploreRooms = signedInPage('ExploreRooms');
const HomeSearch = lazyPlace<object>(() =>
  import('./client/home/Search').then((module) => module.HomeSearch)
);
const SpaceSearch = lazyPlace<object>(() =>
  import('./client/space/Search').then((module) => module.SpaceSearch)
);

export const createRouter = (
  clientConfig: ClientConfig,
  screenSize: ScreenSize,
  backend: AppBackend
) => {
  const { hashRouter } = clientConfig;
  // A login token in the address leaves it before any route sees it.
  captureSsoReturn(hashRouter);
  // An index page that only leads on to another replaces its own history
  // entry when the app starts on it, so that Back does not come back to it.
  // Reached from inside the app, the page it leads to takes the place of
  // the navigation: replacing would erase the entry of the page before it.
  let started = false;
  const leadOn = (path: string) => (started ? pushRedirect(path) : redirect(path));
  // An old address that now has another one (Direct and Inbox became parts of
  // Home) takes the place of its own history entry when the browser is
  // already on it: at the start, and on Back or Forward to an entry saved
  // before. A link followed inside the app arrives at the new address.
  let committedHref = window.location.href;
  let carriedOwner: EntryOwner | undefined;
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
    const arrived = !started || window.location.href !== committedHref;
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
    // Until the first address is known, the splash of the start stays in sight.
    <Route errorElement={<RouteErrorScreen />} hydrateFallbackElement={<ConfigConfigLoading />}>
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
          // The page that is open stays until the client is loaded.
          return loadSignedInForPage()?.then(() => null) ?? null;
        }}
        element={<SignedInClient />}
      >
        {/* Explore Rooms has the Home list beside it: one element for both, so
            that the list stays as it is on the way there and back. */}
        <Route element={<HomePages />}>
          <Route path={HOME_PATH}>
            {mobile ? null : <Route index element={<StartPage />} />}
            <Route path={_CREATE_PATH} loader={createLoader('room')} element={null} />
            <Route
              path={_SEARCH_PATH}
              element={
                <LazyPartBoundary label="Search" show="message">
                  <HomeSearch />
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
        <Route path={SPACE_PATH} element={<SpacePages />}>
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
                <SpaceSearch />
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
  started = router.state.initialized;
  routerRef = router;
  followAddress(router);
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
