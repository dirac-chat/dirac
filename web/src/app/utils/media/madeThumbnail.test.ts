import test from 'node:test';
import assert from 'node:assert/strict';
import { asksForMadeThumbnail } from './madeThumbnail';

const picture = { encrypted: true, madeHere: true, showOriginal: false, failed: false };

test('an encrypted picture is asked as a thumbnail only where one is made of it', () => {
  assert.equal(asksForMadeThumbnail(picture), true);
  // The pre-fetch is off, or the host has none: the picture itself, asked once.
  assert.equal(asksForMadeThumbnail({ ...picture, madeHere: false }), false);
  // The homeserver makes thumbnails of a picture that is not encrypted.
  assert.equal(asksForMadeThumbnail({ ...picture, encrypted: false }), false);
  assert.equal(asksForMadeThumbnail({ ...picture, showOriginal: true }), false);
  assert.equal(asksForMadeThumbnail({ ...picture, failed: true }), false);
});
