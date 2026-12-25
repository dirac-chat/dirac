import assert from 'node:assert/strict';
import test from 'node:test';
import { matchRoutes } from 'react-router-dom';
import {
  EXPLORE_PATH,
  EXPLORE_SERVER_PATH,
  HOME_ROOM_PATH,
  LOGIN_PATH,
  REGISTER_PATH,
  RESET_PASSWORD_PATH,
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
} from './paths';
import * as address from './pathUtils';

const SPACE = '!guild:example.org';
const ROOM = '#tide/pool?50%:example.org';
const EVENT = '$a/b+c%';

test('every address reads back as what it was made of', () => {
  const cases: [string, string, Record<string, string | undefined>][] = [
    [address.getLoginPath('example.org:8448'), LOGIN_PATH, { server: 'example.org:8448' }],
    [address.getLoginPath(), LOGIN_PATH, { server: undefined }],
    [address.getRegisterPath('example.org'), REGISTER_PATH, { server: 'example.org' }],
    [address.getResetPasswordPath('example.org'), RESET_PASSWORD_PATH, { server: 'example.org' }],
    [address.getHomeRoomPath(ROOM), HOME_ROOM_PATH, { roomIdOrAlias: ROOM, eventId: undefined }],
    [address.getHomeRoomPath(ROOM, EVENT), HOME_ROOM_PATH, { roomIdOrAlias: ROOM, eventId: EVENT }],
    [address.getSpacePath(SPACE), SPACE_PATH, { spaceIdOrAlias: SPACE }],
    [address.getSpaceLobbyPath(SPACE), SPACE_LOBBY_PATH, { spaceIdOrAlias: SPACE }],
    [address.getSpaceSearchPath(SPACE), SPACE_SEARCH_PATH, { spaceIdOrAlias: SPACE }],
    [
      address.getSpaceRoomPath(SPACE, ROOM, EVENT),
      SPACE_ROOM_PATH,
      { spaceIdOrAlias: SPACE, roomIdOrAlias: ROOM, eventId: EVENT },
    ],
    [address.getExplorePath(), EXPLORE_PATH, {}],
    [address.getExploreServerPath('a.example:8'), EXPLORE_SERVER_PATH, { server: 'a.example:8' }],
  ];
  cases.forEach(([path, pattern, params]) => {
    const match = matchRoutes([{ path: pattern }], path)?.[0];
    assert.ok(match, `${path} is no ${pattern}`);
    Object.entries(params).forEach(([name, value]) => assert.equal(match.params[name], value));
  });
});

test('a query leaves out what has no value', () => {
  assert.equal(
    address.withSearchParam('/home/search/', { term: 'a b&c', global: undefined, order: '' }),
    '/home/search/?term=a+b%26c'
  );
  assert.equal(address.withSearchParam('/home/', {}), '/home/');
});

test('a path stays one of the app however many slashes it starts with', () => {
  ['//other.example/', '////other.example/', '/\\other.example/', 'other.example/'].forEach(
    (path) => assert.equal(address.pathInApp(path), '/other.example/', path)
  );
  assert.equal(address.pathInApp('/home/?a=1#b//c'), '/home/?a=1#b//c');
});
