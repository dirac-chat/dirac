import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPath, matchRoutes } from 'react-router-dom';
import { LEGACY_ROUTE_PATHS, isLegacyAppPath, toCurrentAppPath } from './pathCompat';
import {
  EXPLORE_PATH,
  HOME_CREATE_PATH,
  HOME_INVITES_PATH,
  HOME_NEW_CHAT_PATH,
  HOME_NOTIFICATIONS_PATH,
  HOME_PATH,
  HOME_ROOM_PATH,
  HOME_SEARCH_PATH,
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
} from './paths';

// Invented identifiers, encoded as the app writes them into addresses.
const ROOM = '!aBcDeFgHiJ%3Aexample.org';
const ALIAS = '%23lounge%3Aexample.org';
const EVENT = '%24Xy12-event_id%3Aexample.org';
const SPACE = '!sPaCe%3Aexample.org';
const USER = '%40riley%3Aexample.org';

/**
 * Every address the app has saved or linked (paths.ts has been the same since
 * the first release), and where it leads now. The old Direct and Inbox
 * sections are parts of Home; everything else stays as it is.
 */
const TABLE: [from: string, to: string][] = [
  // Direct
  ['/direct/', '/home/'],
  ['/direct', '/home/'],
  ['/DIRECT/', '/home/'],
  ['/direct/create/', '/home/new-chat/'],
  ['/direct/create', '/home/new-chat/'],
  [`/direct/create/?userId=${USER}`, `/home/new-chat/?userId=${USER}`],
  [`/direct/${ROOM}/`, `/home/${ROOM}/`],
  [`/direct/${ROOM}`, `/home/${ROOM}`],
  [`/direct/${ALIAS}/`, `/home/${ALIAS}/`],
  [`/direct/${ROOM}/${EVENT}/`, `/home/${ROOM}/${EVENT}/`],
  [`/direct/${ROOM}/?thread=${EVENT}`, `/home/${ROOM}/?thread=${EVENT}`],
  [
    `/direct/${ROOM}/${EVENT}/?viaServers=example.org%2Cexample.net&thread=${EVENT}`,
    `/home/${ROOM}/${EVENT}/?viaServers=example.org%2Cexample.net&thread=${EVENT}`,
  ],
  [`/direct/${ROOM}/#part`, `/home/${ROOM}/#part`],
  ['/direct/?x=1', '/home/?x=1'],
  // Written another way that the router still takes for the old address:
  // encoded letters, another case, repeated slashes.
  [`/d%69rect/${ROOM}/`, `/home/${ROOM}/`],
  ['/direct/cr%65ate/?userId=x', '/home/new-chat/?userId=x'],
  ['/direct/create//?userId=x', '/home/new-chat/?userId=x'],
  ['/direct//create/', '/home/new-chat/'],
  ['/Direct/Create/', '/home/new-chat/'],
  [`/direct//${ROOM}/`, `/home/${ROOM}/`],
  // Inbox
  ['/inbox/', '/home/notifications/'],
  ['/inbox', '/home/notifications/'],
  ['/inbox/notifications/', '/home/notifications/'],
  ['/inbox/notifications/?only=highlight', '/home/notifications/?only=highlight'],
  ['/inbox/Notifications', '/home/notifications/'],
  ['/inbox/invites/', '/home/invites/'],
  ['/inbox/invites', '/home/invites/'],
  ['/inbox/unknown/', '/home/notifications/'],
  ['/inbox/invites//', '/home/invites/'],
  ['/inbox/inv%69tes/', '/home/invites/'],
  ['/%69nbox/', '/home/notifications/'],
  // The old placeholder under Home
  ['/home/join/', '/home/'],
  ['/home/join', '/home/'],
  ['/home/j%6Fin/', '/home/'],
  ['/home/JOIN/', '/home/'],
  // Unchanged: Home and its pages
  ['/home/', '/home/'],
  ['/home/search/?term=hello', '/home/search/?term=hello'],
  ['/home/notifications/?only=highlight', '/home/notifications/?only=highlight'],
  ['/home/invites/', '/home/invites/'],
  [`/home/new-chat/?userId=${USER}`, `/home/new-chat/?userId=${USER}`],
  [`/home/${ROOM}/`, `/home/${ROOM}/`],
  [`/home/${ROOM}/${EVENT}/?thread=${EVENT}`, `/home/${ROOM}/${EVENT}/?thread=${EVENT}`],
  [`/home/${ALIAS}/`, `/home/${ALIAS}/`],
  // Unchanged: spaces
  [`/${SPACE}/`, `/${SPACE}/`],
  [`/${SPACE}/lobby/`, `/${SPACE}/lobby/`],
  [`/${SPACE}/search/`, `/${SPACE}/search/`],
  [`/${SPACE}/${ROOM}/`, `/${SPACE}/${ROOM}/`],
  [
    `/${SPACE}/${ROOM}/${EVENT}/?viaServers=example.org`,
    `/${SPACE}/${ROOM}/${EVENT}/?viaServers=example.org`,
  ],
  [`/${ALIAS}/`, `/${ALIAS}/`],
  // A space or room whose identifier only starts like an old section
  ['/directory/', '/directory/'],
  ['/inboxes/', '/inboxes/'],
  // Unchanged: the rest of the app
  ['/', '/'],
  ['/explore/', '/explore/'],
  ['/explore/featured/', '/explore/featured/'],
  ['/explore/example.org/?term=x', '/explore/example.org/?term=x'],
  ['/login/', '/login/'],
  ['/login/example.org/', '/login/example.org/'],
  ['/register/', '/register/'],
  ['/reset-password/', '/reset-password/'],
];

test('every address the app has used leads to its place in Home', () => {
  TABLE.forEach(([from, to]) => {
    assert.equal(toCurrentAppPath(from), to, from);
    assert.equal(isLegacyAppPath(from), from !== to, from);
  });
});

test('a mapped address is current: mapping it again changes nothing', () => {
  TABLE.forEach(([, to]) => assert.equal(toCurrentAppPath(to), to, to));
});

test('a saved place where something was created leads to Home: it asks for nothing again', () => {
  ['/create', '/create/', '/home/create/', '/home/create'].forEach((from) =>
    assert.equal(toCurrentAppPath(from), '/home/', from)
  );
});

const pathnameOf = (path: string) => path.split(/[?#]/)[0];
const matches = (pattern: string, path: string) =>
  matchPath({ path: pattern, end: true }, pathnameOf(path)) !== null;

test('each old Direct and Inbox address lands on the Home route that shows the same', () => {
  const home: Record<string, string> = {
    '/direct/': HOME_PATH,
    '/direct/create/': HOME_NEW_CHAT_PATH,
    [`/direct/${ROOM}/`]: HOME_ROOM_PATH,
    [`/direct/${ROOM}/${EVENT}/`]: HOME_ROOM_PATH,
    '/inbox/': HOME_NOTIFICATIONS_PATH,
    '/inbox/notifications/': HOME_NOTIFICATIONS_PATH,
    '/inbox/invites/': HOME_INVITES_PATH,
  };
  Object.entries(home).forEach(([from, pattern]) => {
    assert.ok(matches(pattern, toCurrentAppPath(from)), `${from} -> ${pattern}`);
  });
  // A room lands on the room route with its identifiers intact, decoded by
  // the router as before.
  const [room] =
    matchRoutes([{ path: HOME_ROOM_PATH }], toCurrentAppPath(`/direct/${ALIAS}/${EVENT}/`)) ?? [];
  assert.equal(room?.params.roomIdOrAlias, '#lounge:example.org');
  assert.equal(room?.params.eventId, '$Xy12-event_id:example.org');
});

test('the pages under Home are not taken for a room', () => {
  // Static segments rank above the room segment in the route table, as
  // create/ and search/ always did.
  [
    HOME_CREATE_PATH,
    HOME_SEARCH_PATH,
    HOME_NOTIFICATIONS_PATH,
    HOME_INVITES_PATH,
    HOME_NEW_CHAT_PATH,
  ].forEach((pattern) => {
    assert.ok(matches(pattern, pattern), pattern);
  });
  // A space address is never mistaken for an old section.
  [SPACE_PATH, SPACE_LOBBY_PATH, SPACE_SEARCH_PATH, SPACE_ROOM_PATH].forEach((pattern) => {
    assert.ok(!isLegacyAppPath(pattern.replace(':spaceIdOrAlias', SPACE)), pattern);
  });
});

test('the router takes every old address to its redirect, not to a space', () => {
  // The top-level patterns of the route table, in the router's ranking.
  const routes = [
    ...LEGACY_ROUTE_PATHS,
    HOME_PATH,
    HOME_CREATE_PATH,
    HOME_SEARCH_PATH,
    HOME_NOTIFICATIONS_PATH,
    HOME_INVITES_PATH,
    HOME_NEW_CHAT_PATH,
    HOME_ROOM_PATH,
    SPACE_PATH,
    SPACE_LOBBY_PATH,
    SPACE_SEARCH_PATH,
    SPACE_ROOM_PATH,
    EXPLORE_PATH,
  ].map((path) => ({ path }));
  const legacy = new Set(LEGACY_ROUTE_PATHS);
  TABLE.filter(([from, to]) => from !== to && !from.toLowerCase().startsWith('/home/')).forEach(
    ([from]) => {
      const matched = matchRoutes(routes, pathnameOf(from));
      const pattern = matched?.[matched.length - 1]?.route.path ?? '';
      assert.ok(legacy.has(pattern), `${from} matched ${pattern}`);
    }
  );
  // And nothing current is taken for an old address.
  TABLE.filter(([from, to]) => from === to).forEach(([path]) => {
    const matched = matchRoutes(routes, pathnameOf(path));
    const pattern = matched?.[matched.length - 1]?.route.path ?? '';
    assert.ok(!legacy.has(pattern), `${path} matched ${pattern}`);
  });
});
