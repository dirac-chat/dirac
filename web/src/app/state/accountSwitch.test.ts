import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter, redirect } from 'react-router-dom';
import type { Path } from 'react-router-dom';
import type { RoomSummary, SpaceNode } from '../../backend/protocol.gen';
import {
  AccountView,
  destinationPath,
  dropPendingSwitch,
  endPendingSwitch,
  followForSwitch,
  getPendingSwitch,
  leaveSwitch,
  putRightState,
  samePath,
  startPendingSwitch,
  subscribePendingSwitch,
  switchState,
  switchedAccount,
  waitForSwitch,
} from './accountSwitch';
import {
  getDirectRoomPath,
  getHomeRoomPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
} from '../pages/pathUtils';

const room = (roomId: string, extra: Partial<RoomSummary> = {}): RoomSummary =>
  ({
    roomId,
    name: roomId,
    membership: 'joined',
    isDirect: false,
    directTargets: [],
    isSpace: false,
    ...extra,
  } as RoomSummary);

const space = (roomId: string, children: string[]): SpaceNode => ({
  roomId,
  children: children.map((child) => ({ roomId: child, via: ['example.org'] })) as never,
});

const view = (
  rooms: RoomSummary[],
  spaces: SpaceNode[],
  saved: Record<string, Path> = {},
  mobile = false
): AccountView => {
  const byId = new Map(rooms.map((r) => [r.roomId, r]));
  return {
    rooms: { get: (id) => byId.get(id), all: () => rooms },
    spaces,
    savedPath: (navId) => saved[navId],
    mobile,
  };
};

const path = (pathname: string, search = ''): Path => ({ pathname, search, hash: '' });

const studio = room('!studio:example.org', { isSpace: true });
const general = room('!general:example.org');
const art = room('!art:example.org');
const dm = room('!dm:example.org', { isDirect: true });
const stray = room('!stray:example.org');

test('home, notifications and invites have fixed addresses', () => {
  const v = view([], []);
  assert.equal(destinationPath(v, { kind: 'home' }), '/home/');
  assert.equal(destinationPath(v, { kind: 'notifications' }), '/home/notifications/');
  assert.equal(destinationPath(v, { kind: 'invites' }), '/home/invites/');
  assert.equal(destinationPath(v, { kind: 'path', path: '/explore/' }), '/explore/');
});

test('a space opens at the room last open in it', () => {
  const saved = getSpaceRoomPath(studio.roomId, art.roomId);
  const v = view([studio, general, art], [space(studio.roomId, [general.roomId, art.roomId])], {
    [studio.roomId]: path(saved, '?thread=%24t'),
  });
  assert.equal(
    destinationPath(v, { kind: 'space', spaceId: studio.roomId }),
    `${saved}?thread=%24t`
  );
});

test('a space whose last room was left opens its lobby', () => {
  const saved = getSpaceRoomPath(studio.roomId, art.roomId);
  const v = view(
    [studio, general, { ...art, membership: 'left' } as RoomSummary],
    [space(studio.roomId, [general.roomId, art.roomId])],
    { [studio.roomId]: path(saved) }
  );
  assert.equal(
    destinationPath(v, { kind: 'space', spaceId: studio.roomId }),
    getSpaceLobbyPath(studio.roomId)
  );
});

test('a space whose last room moved out of it opens its lobby', () => {
  const saved = getSpaceRoomPath(studio.roomId, stray.roomId);
  const v = view([studio, general, stray], [space(studio.roomId, [general.roomId])], {
    [studio.roomId]: path(saved),
  });
  assert.equal(
    destinationPath(v, { kind: 'space', spaceId: studio.roomId }),
    getSpaceLobbyPath(studio.roomId)
  );
});

test("a space's lobby stays its lobby", () => {
  const saved = getSpaceLobbyPath(studio.roomId);
  const v = view([studio], [space(studio.roomId, [])], { [studio.roomId]: path(saved) });
  assert.equal(destinationPath(v, { kind: 'space', spaceId: studio.roomId }), saved);
});

test('a space the account left opens Home', () => {
  const v = view([], [], {});
  assert.equal(destinationPath(v, { kind: 'space', spaceId: studio.roomId }), '/home/');
});

test('a space on a phone opens its room list', () => {
  const saved = getSpaceRoomPath(studio.roomId, art.roomId);
  const v = view(
    [studio, art],
    [space(studio.roomId, [art.roomId])],
    { [studio.roomId]: path(saved) },
    true
  );
  assert.equal(
    destinationPath(v, { kind: 'space', spaceId: studio.roomId }),
    getSpacePath(studio.roomId)
  );
});

test('a saved address by alias is checked against the room of that alias', () => {
  const aliased = { ...art, canonicalAlias: '#art:example.org' };
  const saved = getSpaceRoomPath(studio.roomId, '#art:example.org');
  const v = view([studio, aliased], [space(studio.roomId, [art.roomId])], {
    [studio.roomId]: path(saved),
  });
  assert.equal(destinationPath(v, { kind: 'space', spaceId: studio.roomId }), saved);
});

test('a room opens in its space, a direct chat in Direct, another room in Home', () => {
  const v = view([studio, art, dm, stray], [space(studio.roomId, [art.roomId])]);
  assert.equal(
    destinationPath(v, { kind: 'room', roomId: art.roomId, eventId: '$e' }),
    getSpaceRoomPath(studio.roomId, art.roomId, '$e')
  );
  assert.equal(
    destinationPath(v, { kind: 'room', roomId: dm.roomId }),
    getDirectRoomPath(dm.roomId)
  );
  assert.equal(
    destinationPath(v, { kind: 'room', roomId: stray.roomId, threadId: '$t' }),
    `${getHomeRoomPath(stray.roomId)}?thread=%24t`
  );
});

test('a room the account is not in opens Home', () => {
  const v = view([], []);
  assert.equal(destinationPath(v, { kind: 'room', roomId: art.roomId }), '/home/');
});

test('a room in a space the account left opens in Home', () => {
  const v = view([art], [space(studio.roomId, [art.roomId])]);
  assert.equal(
    destinationPath(v, { kind: 'room', roomId: art.roomId }),
    getHomeRoomPath(art.roomId)
  );
});

test('addresses compare equal whatever their encoding and trailing slash', () => {
  assert.ok(samePath('/home/!a%3Aexample.org/', '/home/!a:example.org'));
  assert.ok(samePath('/home/?thread=%24t', '/home?thread=$t'));
  assert.ok(!samePath('/home/!a:example.org/', '/home/!b:example.org/'));
  assert.ok(samePath('/', '/'));
});

test('a pending switch ends once, and a newer one drops the older', () => {
  const ended: Array<[number, boolean]> = [];
  const make = (seq: number) => ({
    seq,
    account: `@${seq}:example.org`,
    signIn: undefined,
    path: '/home/',
    fromKey: 'k',
    settle: (shown: boolean) => ended.push([seq, shown]),
  });
  let heard = 0;
  const stop = subscribePendingSwitch(() => {
    heard += 1;
  });
  startPendingSwitch(make(1));
  startPendingSwitch(make(2));
  assert.deepEqual(ended, [[1, false]]);
  assert.equal(getPendingSwitch()?.seq, 2);
  endPendingSwitch(1, true);
  assert.equal(getPendingSwitch()?.seq, 2);
  endPendingSwitch(2, true);
  assert.equal(getPendingSwitch(), undefined);
  assert.deepEqual(ended, [
    [1, false],
    [2, true],
  ]);
  startPendingSwitch(make(3));
  dropPendingSwitch();
  assert.deepEqual(ended[ended.length - 1], [3, false]);
  assert.ok(heard >= 4);
  stop();
});

test("a switch's history entry names its account, other entries none", () => {
  assert.equal(switchedAccount(switchState('@a:example.org')), '@a:example.org');
  assert.equal(switchedAccount(null), undefined);
  assert.equal(switchedAccount({ other: 1 }), undefined);
  assert.equal(switchedAccount({ diracAccount: 3 }), undefined);
});

test('Home opens at its last room while that room is there, else at its list', () => {
  const saved = { home: path(getHomeRoomPath(stray.roomId)) };
  assert.equal(
    destinationPath(view([stray], [], saved), { kind: 'home' }),
    getHomeRoomPath(stray.roomId)
  );
  assert.equal(destinationPath(view([], [], saved), { kind: 'home' }), '/home/');
  assert.equal(destinationPath(view([stray], [], saved, true), { kind: 'home' }), '/home/');
  [
    '/home/search/',
    '/home/notifications/',
    '/home/invites/',
    '/home/new-chat/',
    '/explore/',
    '/explore/example.org/',
  ].forEach((page) =>
    assert.equal(destinationPath(view([], [], { home: path(page) }), { kind: 'home' }), page)
  );
  // Not a page of Home, whoever kept it.
  assert.equal(
    destinationPath(view([], [], { home: path('/create/') }), { kind: 'home' }),
    '/home/'
  );
});

test('an address that was typed wrong does not keep its account from opening', () => {
  const saved = {
    home: path('/home/%23fifty%zz:example.org/'),
    [studio.roomId]: path(`${getSpacePath(studio.roomId)}/%23fifty%zz:example.org/`),
  };
  const v = view([studio, stray], [space(studio.roomId, [])], saved);
  assert.equal(destinationPath(v, { kind: 'home' }), '/home/');
  assert.equal(
    destinationPath(v, { kind: 'space', spaceId: studio.roomId }),
    getSpaceLobbyPath(studio.roomId)
  );
});

test('a space never opened on a desktop opens at its lobby, on a phone at its list', () => {
  const v = view([studio], [space(studio.roomId, [])]);
  assert.equal(
    destinationPath(v, { kind: 'space', spaceId: studio.roomId }),
    getSpaceLobbyPath(studio.roomId)
  );
  const phone = view([studio], [space(studio.roomId, [])], {}, true);
  assert.equal(
    destinationPath(phone, { kind: 'space', spaceId: studio.roomId }),
    getSpacePath(studio.roomId)
  );
});

/** A followed router whose space page leads on to the space's lobby, and one page loads first. */
const routerAt = (start: string) => {
  const lead = { path: '/space/', loader: () => redirect('/space/lobby/') };
  const pages = ['/home/', '/home/room/', '/space/lobby/', '/space/room/', '/other/room/'];
  const slow = { path: '/slow/', loader: () => null };
  const router = createMemoryRouter([lead, slow, ...pages.map((page) => ({ path: page }))], {
    initialEntries: ['/home/', start],
  });
  followForSwitch(router);
  return router;
};
type TestRouter = ReturnType<typeof routerAt>;
const putRight = (router: TestRouter, to: string) =>
  router.navigate(to, { replace: true, state: putRightState() });
const pathOf = (router: TestRouter) => router.state.location.pathname;
/** A switch that waits from now on, and whether the user has left it. */
const waits = () => {
  const told = { left: false, arrived: () => undefined as void };
  told.arrived = waitForSwitch(() => {
    told.left = true;
  });
  return told;
};

test('a switch that waits ends when the user goes elsewhere, though they come back', async () => {
  const router = routerAt('/home/room/');
  const one = waits();
  await router.navigate('/space/room/');
  assert.equal(one.left, true);
  await router.navigate(-1);
  assert.equal(pathOf(router), '/home/room/');
});

test('a switch that waits ends at the press on a page that leads on to another', async () => {
  const router = routerAt('/home/room/');
  const one = waits();
  const gone = router.navigate('/space/');
  assert.equal(one.left, true, 'at once');
  await gone;
  assert.equal(pathOf(router), '/space/lobby/');
});

test('a switch goes on where the address is put right, however often and wherever it leads', async () => {
  const router = routerAt('/home/room/');
  const one = waits();
  await putRight(router, '/space/room/');
  await putRight(router, '/other/room/');
  assert.equal(one.left, false);
  await putRight(router, '/space/');
  assert.equal(pathOf(router), '/space/lobby/');
  assert.equal(one.left, false);
  await router.navigate('/home/');
  assert.equal(one.left, true);
});

test('a switch asked for between two corrections of the address goes on', async () => {
  const router = routerAt('/home/room/');
  await putRight(router, '/space/room/');
  const one = waits();
  await putRight(router, '/other/room/');
  assert.equal(one.left, false);
});

test('a switch asked for while an address is on its way stands on that one', async () => {
  const router = routerAt('/home/');
  const going = router.navigate('/slow/', { replace: true });
  const one = waits();
  await going;
  assert.equal(pathOf(router), '/slow/');
  assert.equal(one.left, false);
  await router.navigate('/home/room/');
  assert.equal(one.left, true);
});

test('Back to an address that was put right once is the way elsewhere', async () => {
  const router = routerAt('/home/room/');
  await putRight(router, '/space/');
  await router.navigate('/home/');
  const one = waits();
  await router.navigate(-1);
  assert.equal(pathOf(router), '/space/lobby/');
  assert.equal(one.left, true);
  await putRight(router, '/space/room/');
  await router.navigate('/home/');
  const two = waits();
  await router.navigate(-1);
  assert.equal(pathOf(router), '/space/room/');
  assert.equal(two.left, true);
});

test('a press while the address is put right is the way elsewhere', async () => {
  const router = routerAt('/home/room/');
  const one = waits();
  await Promise.all([putRight(router, '/space/'), router.navigate('/home/')]);
  assert.equal(pathOf(router), '/home/');
  assert.equal(one.left, true);
});

test('a switch goes on where a new router starts, also at a page that leads on', async () => {
  routerAt('/home/room/');
  const one = waits();
  const router = routerAt('/space/');
  assert.equal(router.state.initialized, false);
  await new Promise<void>((resolve) => {
    router.subscribe((state) => {
      if (state.initialized) resolve();
    });
  });
  assert.equal(pathOf(router), '/space/lobby/');
  assert.equal(one.left, false);
  await router.navigate('/home/');
  assert.equal(one.left, true);
});

test('a switch that arrived hears of no address, one that is left hears it once', async () => {
  const router = routerAt('/home/room/');
  const one = waits();
  one.arrived();
  await router.navigate('/space/room/');
  assert.equal(one.left, false);
  const two = waits();
  leaveSwitch();
  assert.equal(two.left, true);
  two.left = false;
  await router.navigate('/home/');
  assert.equal(two.left, false);
});
