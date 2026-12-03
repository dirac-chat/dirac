import assert from 'node:assert/strict';
import test from 'node:test';
import { KEY_NOT_KEPT, keyKeptAfter } from './keyKept';

test('a new key is not kept until it was saved or copied', () => {
  assert.equal(KEY_NOT_KEPT.kept, false);
  assert.equal(keyKeptAfter(KEY_NOT_KEPT, { kind: 'saved' }).kept, true);
  assert.equal(keyKeptAfter(KEY_NOT_KEPT, { kind: 'copied' }).kept, true);
});

test('a closed Save dialog, a failed save and a failed copy keep nothing and say so', () => {
  const cancelled = keyKeptAfter(KEY_NOT_KEPT, { kind: 'saveCancelled' });
  assert.equal(cancelled.kept, false);
  assert.match(cancelled.notice ?? '', /not saved: the Save dialog was closed/);
  const failed = keyKeptAfter(KEY_NOT_KEPT, {
    kind: 'saveFailed',
    message: 'The file was not saved: no room left.',
  });
  assert.equal(failed.kept, false);
  assert.match(failed.notice ?? '', /^The file was not saved: no room left\. Try again/);
  const notCopied = keyKeptAfter(KEY_NOT_KEPT, { kind: 'copyFailed' });
  assert.equal(notCopied.kept, false);
  assert.match(notCopied.notice ?? '', /could not be copied/);
});

test('a failure after the key was kept does not take it back', () => {
  const kept = keyKeptAfter(KEY_NOT_KEPT, { kind: 'copied' });
  assert.equal(keyKeptAfter(kept, { kind: 'saveCancelled' }).kept, true);
  assert.equal(keyKeptAfter(kept, { kind: 'saveFailed', message: 'Failed.' }).kept, true);
  assert.equal(keyKeptAfter(kept, { kind: 'copyFailed' }).kept, true);
});

test('a copy keeps the key while a save is still under way, whatever the save does', () => {
  // The save is asked first and answers last.
  let state = keyKeptAfter(KEY_NOT_KEPT, { kind: 'copied' });
  assert.equal(state.kept, true);
  state = keyKeptAfter(state, { kind: 'saveCancelled' });
  assert.equal(state.kept, true);
  // A failed copy after a successful save keeps the key too, and a success
  // clears what an earlier failure said.
  state = keyKeptAfter(KEY_NOT_KEPT, { kind: 'copyFailed' });
  state = keyKeptAfter(state, { kind: 'saved' });
  assert.deepEqual(state, { kept: true });
});

test('showing the key to write it down lets the dialog go on', () => {
  const failed = keyKeptAfter(KEY_NOT_KEPT, { kind: 'copyFailed' });
  assert.equal(failed.kept, false);
  assert.match(failed.notice ?? '', /show it and write it down/);
  assert.deepEqual(keyKeptAfter(failed, { kind: 'shown' }), { kept: true });
});
