import test from 'node:test';
import assert from 'node:assert/strict';
import { getAppPathFromHref } from './pathUtils';

const PLAIN = 'https://app.example/';
const HASH = 'https://app.example/#/';

test('the path of an address of the app is the one its router has', () => {
  assert.equal(getAppPathFromHref(PLAIN, 'https://app.example/home/?a=1#b'), '/home/?a=1#b');
  assert.equal(getAppPathFromHref(HASH, 'https://app.example/#/home/?a=1'), '/home/?a=1');
  assert.equal(getAppPathFromHref(HASH, 'https://app.example/#home/'), '/home/');
  assert.equal(
    getAppPathFromHref('https://app.example/sub/', 'https://app.example/sub/home/'),
    '/home/'
  );
});

test('the path stays one of the app however many slashes it starts with', () => {
  [
    [PLAIN, 'https://app.example//other.example/'],
    [PLAIN, 'https://app.example////other.example/'],
    // As the start of the app asks, whichever router it has.
    [PLAIN, 'https://app.example//other.example/#/'],
    [HASH, 'https://app.example/#//other.example/'],
    [HASH, 'https://app.example/#/\\other.example/'],
  ].forEach(([base, href]) =>
    assert.match(getAppPathFromHref(base, href), /^\/other\.example\//, href)
  );
});
