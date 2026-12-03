import test from 'node:test';
import assert from 'node:assert/strict';
import { statusText } from './downloadStatusText';

test('a failed download says why', () => {
  const base = { id: 'a', filename: 'sky.heic', received: 0 };
  assert.equal(
    statusText({ ...base, status: 'error', error: 'the homeserver answered 404' }),
    'Failed to download sky.heic: the homeserver answered 404'
  );
  assert.equal(statusText({ ...base, status: 'error' }), 'Failed to download sky.heic');
  assert.equal(statusText({ ...base, status: 'done' }), 'Downloaded sky.heic');
});
