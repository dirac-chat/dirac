import test from 'node:test';
import assert from 'node:assert/strict';
import { PictureLoading, appPicturesLoad, messageMediaLoads } from './pictureLoading';

test('what loads by itself in each mode', () => {
  const answers = (loading: PictureLoading) => [
    messageMediaLoads(loading, false),
    messageMediaLoads(loading, true),
    appPicturesLoad(loading),
  ];
  // In messages; the same where data counts; people, rooms and emoji.
  assert.deepEqual(answers('always'), [true, true, true]);
  assert.deepEqual(answers('unmetered'), [true, false, true]);
  assert.deepEqual(answers('never'), [false, false, true]);
  assert.deepEqual(answers('nothing'), [false, false, false]);
});
