import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJECT_URL_GRACE_MS,
  blobOfObjectUrl,
  holdObjectUrl,
  objectUrlAlive,
  objectUrlFor,
} from './objectUrls';

const revoked: string[] = [];
let made = 0;
URL.createObjectURL = () => {
  made += 1;
  return `blob:test/${made}`;
};
URL.revokeObjectURL = (url: string) => {
  revoked.push(url);
};

test('one blob has one URL, which lives while anyone holds it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const blob = new Blob(['picture']);
  const url = objectUrlFor(blob);
  assert.equal(objectUrlFor(blob), url);
  assert.equal(blobOfObjectUrl(url), blob);
  const first = holdObjectUrl(url);
  const second = holdObjectUrl(url);
  first();
  t.mock.timers.tick(OBJECT_URL_GRACE_MS * 10);
  assert.equal(objectUrlAlive(url), true, 'still held by the second');
  assert.equal(revoked.includes(url), false);
  second();
  // A row mounted again within the grace gets the same URL, still loading.
  t.mock.timers.tick(OBJECT_URL_GRACE_MS - 1);
  assert.equal(objectUrlFor(blob), url);
  const again = holdObjectUrl(url);
  t.mock.timers.tick(OBJECT_URL_GRACE_MS * 10);
  assert.equal(objectUrlAlive(url), true);
  again();
  t.mock.timers.tick(OBJECT_URL_GRACE_MS);
  assert.equal(objectUrlAlive(url), false);
  assert.ok(revoked.includes(url));
  // Asked again, the blob gets a new URL.
  assert.notEqual(objectUrlFor(blob), url);
});

test('a URL made and never held goes after the grace; a plain address is left alone', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = objectUrlFor(new Blob(['thrown away']));
  t.mock.timers.tick(OBJECT_URL_GRACE_MS);
  assert.equal(objectUrlAlive(url), false);
  const release = holdObjectUrl('https://example.org/picture.png');
  release();
  assert.equal(revoked.includes('https://example.org/picture.png'), false);
});
