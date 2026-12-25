import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { currentNavToActivePath, readNavToActivePath } from './navToActivePath';
import { adoptLegacyLastActivePath, getLastActivePath } from '../pages/lastActivePath';

const withStorage = (t: TestContext, items: Record<string, string>) => {
  const store = new Map(Object.entries(items));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  return store;
};

const ROOM = '!aBcDeF%3Aexample.org';
const EVENT = '%24ev%3Aexample.org';
const SPACE = '!sPaCe%3Aexample.org';
const path = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });

test('a saved Direct conversation stands in for Home when Home has none', () => {
  const saved = currentNavToActivePath({
    direct: path(`/direct/${ROOM}/${EVENT}/`, '?thread=%24root', '#part'),
    inbox: path('/inbox/invites/'),
    [SPACE]: path(`/${SPACE}/${ROOM}/`),
  });
  assert.deepEqual(Object.fromEntries(saved), {
    home: path(`/home/${ROOM}/${EVENT}/`, '?thread=%24root', '#part'),
    [SPACE]: path(`/${SPACE}/${ROOM}/`),
  });
});

test("Home's own saved place wins over a saved Direct one", () => {
  const saved = currentNavToActivePath({
    home: path('/home/notifications/', '?only=highlight'),
    direct: path(`/direct/${ROOM}/`),
  });
  assert.deepEqual(Object.fromEntries(saved), {
    home: path('/home/notifications/', '?only=highlight'),
  });
});

test('a place of Home that cannot be read leaves room for a saved Direct one', () => {
  const direct = path(`/direct/${ROOM}/`);
  const saved = currentNavToActivePath({ home: { pathname: null }, direct });
  assert.deepEqual(Object.fromEntries(saved), { home: path(`/home/${ROOM}/`) });
  assert.equal(currentNavToActivePath({ home: 'home', direct: null }).size, 0);
  assert.equal(currentNavToActivePath(['home']).size, 0);
});

test('old addresses saved under Home are read as their Home places', () => {
  const saved = currentNavToActivePath({
    home: path('/inbox/'),
    broken: { pathname: 3 },
    explore: path('/explore/featured/'),
  });
  assert.deepEqual(Object.fromEntries(saved), {
    home: path('/home/notifications/'),
    explore: path('/explore/featured/'),
  });
});

test("another account's saved places are read the same way", (t) => {
  withStorage(t, {
    'navToActivePath@sam:example.org': JSON.stringify({ direct: path('/direct/create/') }),
  });
  assert.deepEqual(readNavToActivePath('@sam:example.org', 'home'), path('/home/new-chat/'));
  assert.equal(readNavToActivePath('@sam:example.org', 'direct'), undefined);
});

test('the one address kept before accounts had their own goes to the account', (t) => {
  const store = withStorage(t, { last_active_path: `/direct/${ROOM}/` });
  adoptLegacyLastActivePath('@riley:example.org');
  assert.equal(getLastActivePath('@riley:example.org'), `/home/${ROOM}/`);
  assert.equal(store.has('last_active_path'), false);
});

test("the account's own address is not replaced by the old one", (t) => {
  const store = withStorage(t, {
    last_active_path: `/direct/${ROOM}/`,
    'last_active_path:@riley:example.org': '/home/invites/',
  });
  adoptLegacyLastActivePath('@riley:example.org');
  assert.equal(getLastActivePath('@riley:example.org'), '/home/invites/');
  assert.equal(store.has('last_active_path'), false);
});
