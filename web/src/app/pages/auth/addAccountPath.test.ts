import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addAccountServer,
  addAccountView,
  getAddAccountPath,
  getAddAccountViewPath,
  pathWithoutAddAccount,
  searchWithoutAddAccount,
  withAddAccountServer,
  withMoreSearchParams,
  withOtherAddAccountServer,
  withoutAddAccount,
} from './addAccountPath';

const at = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });

test('Add Account opens over the page it is asked from, keeping its query', () => {
  const room = at('/home/!abc:example.org/', '?thread=$t1');
  const path = getAddAccountPath(room);
  assert.equal(path, '/home/!abc:example.org/?thread=%24t1&addAccount=1');
  assert.equal(addAccountView(new URL(path, 'https://app.example').search), 'login');
  assert.equal(addAccountView(room.search), undefined);
});

test('the pages of the dialog keep the page under it and their own server', () => {
  const opened = at('/home/', '?addAccount=1&addAccountServer=example.org&username=ann');
  const register = getAddAccountViewPath(opened, 'register', 'example.com');
  const { search } = new URL(register, 'https://app.example');
  assert.equal(addAccountView(search), 'register');
  assert.equal(addAccountServer(search), 'example.com');
  // What the login page filled in is not carried to another page.
  assert.equal(new URLSearchParams(search).get('username'), null);

  const login = getAddAccountViewPath(opened, 'login', 'example.org', { username: 'bob' });
  const loginSearch = new URLSearchParams(new URL(login, 'https://app.example').search);
  assert.equal(loginSearch.get('addAccount'), '1');
  assert.equal(loginSearch.get('username'), 'bob');

  assert.equal(addAccountView('?addAccount=reset'), 'reset');
  assert.equal(addAccountView('?addAccount=anything'), 'login');
});

test('changing the server keeps what the page has, a login token included', () => {
  const returned = at('/home/', '?addAccount=1&loginToken=tok&ssoAttempt=1-2');
  const { search } = new URL(withAddAccountServer(returned, 'example.org'), 'https://app.example');
  const params = new URLSearchParams(search);
  assert.equal(params.get('loginToken'), 'tok');
  assert.equal(params.get('ssoAttempt'), '1-2');
  assert.equal(params.get('addAccountServer'), 'example.org');
});

test('what was filled in for a homeserver goes to no other', () => {
  const opened = at(
    '/home/',
    '?thread=t1&addAccount=register&addAccountServer=blocked.example&username=ann&email=a%40b.c&token=weed'
  );
  const corrected = '/home/?thread=t1&addAccount=register&addAccountServer=example.org';
  assert.equal(withOtherAddAccountServer(opened, 'example.org'), corrected);
  // Nor to one that is picked, or to another page of the dialog.
  assert.equal(getAddAccountViewPath(opened, 'register', 'example.org'), corrected);
  assert.equal(withoutAddAccount(opened), '/home/?thread=t1');
});

test('closing the dialog leaves the page under it as it was', () => {
  const open = at(
    '/home/!abc:example.org/',
    '?thread=t1&addAccount=register&addAccountServer=example.org&email=a%40b.c&loginToken=x&ssoAttempt=y',
    '#top'
  );
  assert.equal(withoutAddAccount(open), '/home/!abc:example.org/?thread=t1#top');
  assert.equal(withoutAddAccount(at('/home/', '?addAccount=1')), '/home/');
});

test('a saved path loses the dialog, and nothing else', () => {
  assert.equal(pathWithoutAddAccount('/home/?addAccount=1&addAccountServer=s'), '/home/');
  assert.equal(pathWithoutAddAccount('/inbox/?x=1'), '/inbox/?x=1');
  assert.equal(pathWithoutAddAccount('/direct/'), '/direct/');
  // The sign-in pages' own names mean something else without the dialog.
  assert.equal(pathWithoutAddAccount('/home/?username=u'), '/home/?username=u');
});

test('search parameters go into the query of a route path, before its anchor', () => {
  assert.equal(withMoreSearchParams('/login/s', { ssoAttempt: '1' }), '/login/s?ssoAttempt=1');
  assert.equal(
    withMoreSearchParams('/home/?addAccount=1', { ssoAttempt: '1' }),
    '/home/?addAccount=1&ssoAttempt=1'
  );
  assert.equal(
    withMoreSearchParams('/home/!r:example.org/?thread=t#later', { ssoAttempt: '1' }),
    '/home/!r:example.org/?thread=t&ssoAttempt=1#later'
  );
  assert.equal(withMoreSearchParams('/login/s#top', { a: 'b' }), '/login/s?a=b#top');
  assert.equal(withMoreSearchParams('/login/s', {}), '/login/s');
});

test('the places an account keeps never keep the dialog', () => {
  assert.equal(searchWithoutAddAccount('?thread=t&addAccount=1&addAccountServer=s'), '?thread=t');
  assert.equal(searchWithoutAddAccount('?addAccount=register&username=u'), '');
  assert.equal(searchWithoutAddAccount('?thread=t'), '?thread=t');
});
