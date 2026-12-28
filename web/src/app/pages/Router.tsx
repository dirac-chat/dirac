import React, { type ComponentType, Suspense, useEffect } from 'react';
import { getDefaultStore } from 'jotai';
import {
  type LoaderFunctionArgs,
  type Location,
  Outlet,
  type RouteObject,
  createBrowserRouter,
  createHashRouter,
  redirect,
  replace,
  useLocation,
} from 'react-router-dom';
import { CallEmbedProvider, CallFrame } from '../components/CallEmbedProvider';
import {
  FeatureErrorBoundary,
  PanelErrorBoundary,
  RouteErrorScreen,
} from '../components/error-boundary';
import { LazyPartBoundary, lazyPart } from '../components/lazy-part';
import { PageRoot } from '../components/page';
import { PutRight } from '../components/PutRight';
import { SplashLoading } from '../components/splash-screen';
import { BelowTopBanner } from '../components/TopBanner';
import { ExploreRooms } from '../features/explore-rooms';
import { NewChat } from '../features/new-chat';
import { SettingsLayer } from '../features/preferences/SettingsLayer';
import { MessageKeysProvider } from '../features/recovery/MessageKeysProvider';
import { Room } from '../features/room';
import { ReadFailureToasts } from '../features/room/NoticeToasts';
import { SpacePage } from '../features/space-rooms';
import { StartPage } from '../features/start-page';
import { type ClientConfig, clientDefaultServer } from '../hooks/useClientConfig';
import { useRefuseStrayFiles } from '../hooks/useFileDrop';
import { changeAddressUnderSurfaces } from '../hooks/useModalHistoryClose';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { followForSwitch } from '../state/accountSwitch';
import { type AppBackend, loggedInAccounts, pickActiveAccount } from '../state/backend';
import { type CreateBoxRequest, createBoxAtom } from '../state/createBox';
import { changeAddressBetweenSteps } from '../state/historySteps';
import { followAddress } from '../state/leftRoom';
import { trimTrailingSlash } from '../utils/common';
import { listenForChatLogCopies } from '../utils/copyChatLog';
import { CallStatusRenderer } from './CallStatusRenderer';
import { PageNotFound } from './PageNotFound';
import { AuthRouteThemeManager, UnAuthRouteThemeManager } from './ThemeManager';
import { setAfterLoginRedirectPath } from './afterLoginRedirectPath';
import { AuthLayout, Login, Register, ResetPassword } from './auth';
import { ServerInfoLoader } from './auth/ServerInfoLoader';
import { takeSsoReturnPath } from './auth/authHistory';
import { ClientBindAtoms, ClientLayout, ClientRoot } from './client';
import { ClientCapabilities } from './client/ClientCapabilities';
import { ClientInitStorageAtom } from './client/ClientInitStorageAtom';
import { ClientNonUIFeatures } from './client/ClientNonUIFeatures';
import { ClientRoomsNotificationPreferences } from './client/ClientRoomsNotificationPreferences';
import { SidebarNav } from './client/SidebarNav';
import { SyncStatus } from './client/SyncStatus';
import { isBrowserEntry, lastPlaceOf, placeOfDeadEntry } from './client/accountPlace';
import { isStaleClientEntry } from './client/clientHistory';
import { Home } from './client/home';
import { Invites, Notifications } from './client/inbox';
import { RouteSpaceProvider, Space } from './client/space';
import { adoptLegacyLastActivePath } from './lastActivePath';
import { LEGACY_ROUTE_PATHS, toCurrentAppPath } from './pathCompat';
import { getHomePath, getLoginPath, joinPathComponent, pathInApp } from './pathUtils';
import {
  CREATE_PATH,
  EXPLORE_PATH,
  EXPLORE_SERVER_PATH,
  HOME_CREATE_PATH,
  HOME_INVITES_PATH,
  HOME_NEW_CHAT_PATH,
  HOME_NOTIFICATIONS_PATH,
  HOME_PATH,
  HOME_ROOM_PATH,
  HOME_SEARCH_PATH,
  LOGIN_PATH,
  REGISTER_PATH,
  RESET_PASSWORD_PATH,
  ROOT_PATH,
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
} from './paths';

/** A search page comes once it is asked for; most starts have none. */
const searchPage = (load: () => Promise<ComponentType>) => {
  const Search = lazyPart<object>(load);
  return (
    <LazyPartBoundary label="Search" show="message">
      <Suspense fallback={null}>
        <Search />
      </Suspense>
    </LazyPartBoundary>
  );
};

const usePhone = () => useScreenSizeContext() === ScreenSize.Mobile;

/** What holds for every page, signed in or not. */
function AnyPage() {
  useRefuseStrayFiles();
  useEffect(listenForChatLogCopies, []);
  return <Outlet />;
}

/** On a phone the list of Home is its page. */
function HomeFront() {
  return usePhone() ? null : <StartPage />;
}

/** On a phone the list of the space is its page; else its lobby is. */
function SpaceFront() {
  const { pathname, search, hash } = useLocation();
  if (usePhone()) return null;
  const lobby = `${trimTrailingSlash(pathname)}/lobby`;
  return <PutRight to={joinPathComponent({ pathname: lobby, search, hash })} />;
}

/** The account that is open, with all that its pages stand in. */
function Client() {
  return (
    <AuthRouteThemeManager>
      <ClientRoot>
        <MessageKeysProvider>
          <ClientInitStorageAtom>
            <ClientCapabilities>
              <ClientRoomsNotificationPreferences>
                <ClientBindAtoms>
                  <ReadFailureToasts>
                    <CallEmbedProvider>
                      <SyncStatus />
                      <BelowTopBanner>
                        <ClientLayout
                          nav={
                            <PanelErrorBoundary label="Sidebar" variant="icon">
                              <SidebarNav />
                            </PanelErrorBoundary>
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
                      </BelowTopBanner>
                      <ClientNonUIFeatures />
                    </CallEmbedProvider>
                  </ReadFailureToasts>
                </ClientBindAtoms>
              </ClientRoomsNotificationPreferences>
            </ClientCapabilities>
          </ClientInitStorageAtom>
        </MessageKeysProvider>
      </ClientRoot>
    </AuthRouteThemeManager>
  );
}

const homePages: RouteObject = {
  element: (
    <PageRoot nav={<Home />}>
      <Outlet />
    </PageRoot>
  ),
  children: [
    { path: HOME_PATH, element: <HomeFront /> },
    {
      path: HOME_SEARCH_PATH,
      element: searchPage(() => import('./client/home/Search').then((part) => part.HomeSearch)),
    },
    { path: HOME_NOTIFICATIONS_PATH, element: <Notifications /> },
    { path: HOME_INVITES_PATH, element: <Invites /> },
    { path: HOME_NEW_CHAT_PATH, element: <NewChat /> },
    { path: HOME_ROOM_PATH, element: <Room scope="home" /> },
    { path: EXPLORE_PATH, element: <ExploreRooms /> },
    { path: EXPLORE_SERVER_PATH, element: <ExploreRooms /> },
  ],
};

const spacePages: RouteObject = {
  element: (
    <RouteSpaceProvider>
      <PageRoot nav={<Space />}>
        <Outlet />
      </PageRoot>
    </RouteSpaceProvider>
  ),
  children: [
    { path: SPACE_PATH, element: <SpaceFront /> },
    { path: SPACE_LOBBY_PATH, element: <SpacePage /> },
    {
      path: SPACE_SEARCH_PATH,
      element: searchPage(() => import('./client/space/Search').then((part) => part.SpaceSearch)),
    },
    { path: SPACE_ROOM_PATH, element: <Room scope="space" /> },
  ],
};

const signInPages: RouteObject[] = [
  { path: LOGIN_PATH, element: <Login /> },
  { path: REGISTER_PATH, element: <Register /> },
  { path: RESET_PASSWORD_PATH, element: <ResetPassword /> },
].map(({ path, element }) => ({ path, element: <ServerInfoLoader>{element}</ServerInfoLoader> }));

type Router = ReturnType<typeof createHashRouter>;

const CLIENT = 'client';

/**
 * The addresses of the app and what each shows. The router stays the same at
 * every width: what a phone shows otherwise is up to the pages.
 */
export const createRouter = (
  clientConfig: ClientConfig,
  _screenSize: ScreenSize,
  backend: AppBackend
): Router => {
  const { accounts } = backend;
  const { hashRouter } = clientConfig;
  const signedIn = () => loggedInAccounts(accounts.all());
  // The loaders run once there is a router, the first of them a moment later.
  let router: Router;

  /** The address that is asked for, as the pages write it. */
  const asked = async ({ request }: LoaderFunctionArgs): Promise<Location> => {
    await null;
    // Another one was asked for meanwhile, which this would be taken for.
    request.signal.throwIfAborted();
    const location = router.state.navigation.location ?? router.state.location;
    const base = trimTrailingSlash(router.basename ?? '');
    const within = base && location.pathname.toLowerCase().startsWith(base.toLowerCase());
    const path = within ? location.pathname.slice(base.length) : location.pathname;
    return { ...location, pathname: pathInApp(path) };
  };

  /** What the browser shows, in the router's words: one without a hash is at `#/`. */
  const shownHref = (): string => {
    const { href, hash } = window.location;
    return hashRouter?.enabled && !hash ? new URL('#/', href).href : href;
  };

  /**
   * Leads on to another address: in the place of one the browser is on
   * already, as at the start or by Back, or as the one step of a link.
   */
  const lead = (to: string) => {
    const from = router.state.navigation.location ?? router.state.location;
    const href = new URL(router.createHref(from), window.location.href).href;
    return href === shownHref() ? replace(to) : redirect(to);
  };

  /** Where whoever is signed out goes, to come back to the address afterwards. */
  const toSignIn = (after?: string) => {
    if (after !== undefined) setAfterLoginRedirectPath(after);
    return lead(getLoginPath(clientDefaultServer(clientConfig)));
  };

  /** Opens the box for something new over what is open, whose address stays. */
  const create = (kind: CreateBoxRequest['kind']) => async (args: LoaderFunctionArgs) => {
    const location = await asked(args);
    if (signedIn().length === 0) return toSignIn(joinPathComponent(location));
    const { matches, location: here } = router.state;
    const inClient = router.state.initialized && matches.some(({ route }) => route.id === CLIENT);
    const account = pickActiveAccount(accounts.all(), backend.lastActive)?.account;
    // Once there: a surface that opens before gets its step written over.
    const stop = router.subscribe(({ initialized, navigation }) => {
      if (!initialized || navigation.state !== 'idle') return;
      stop();
      getDefaultStore().set(createBoxAtom, { kind, account });
    });
    return replace(inClient ? joinPathComponent(here) : getHomePath());
  };

  const old = async (args: LoaderFunctionArgs) =>
    lead(toCurrentAppPath(joinPathComponent(await asked(args))));

  const routes: RouteObject[] = [
    {
      element: <AnyPage />,
      errorElement: <RouteErrorScreen />,
      hydrateFallbackElement: <SplashLoading />,
      children: [
        {
          path: ROOT_PATH,
          loader: async (args) => {
            await asked(args);
            const all = signedIn();
            const open = pickActiveAccount(all, backend.lastActive);
            if (!open) return toSignIn();
            if (all.length === 1) adoptLegacyLastActivePath(open.account);
            return lead(lastPlaceOf(open));
          },
          element: null,
        },
        {
          element: (
            <>
              <UnAuthRouteThemeManager />
              <AuthLayout />
            </>
          ),
          loader: async (args) => {
            await asked(args);
            return signedIn().length > 0 ? lead(takeSsoReturnPath() ?? getHomePath()) : null;
          },
          children: signInPages,
        },
        { path: CREATE_PATH, loader: create('space'), element: null },
        { path: HOME_CREATE_PATH, loader: create('room'), element: null },
        ...[...LEGACY_ROUTE_PATHS, '/home/join/'].map((path) => ({
          path,
          loader: old,
          element: null,
        })),
        {
          id: CLIENT,
          element: <Client />,
          loader: async (args) => {
            const location = await asked(args);
            const there = isBrowserEntry(location);
            if (signedIn().length === 0) {
              // A step of an account signed out here is no link to follow.
              const dead = there && isStaleClientEntry();
              return toSignIn(dead ? undefined : joinPathComponent(location));
            }
            const place = there ? placeOfDeadEntry(backend) : undefined;
            return place === undefined ? null : replace(place);
          },
          // Only what cannot be shown needs a look: every other step is at once.
          shouldRevalidate: () =>
            signedIn().length === 0 || placeOfDeadEntry(backend) !== undefined,
          children: [homePages, spacePages],
        },
        { path: '*', element: <PageNotFound /> },
      ],
    },
  ];

  router = hashRouter?.enabled
    ? createHashRouter(routes, { basename: hashRouter.basename })
    : createBrowserRouter(routes, { basename: import.meta.env.BASE_URL });
  type Navigate = Parameters<typeof changeAddressUnderSurfaces>[0];
  router.navigate = changeAddressUnderSurfaces(
    changeAddressBetweenSteps(router, router.navigate as Navigate)
  ) as Router['navigate'];
  followAddress(router);
  followForSwitch(router);
  return router;
};
