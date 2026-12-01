import { test } from 'node:test';
import assert from 'node:assert/strict';

import { localMediaId } from './sw-local';

test('requests for files the send queue holds are told apart', () => {
  const base = 'https://matrix.example.org/_matrix/client/v1/media';
  assert.equal(localMediaId(`${base}/download/send-queue.localhost/abc`), 'abc');
  assert.equal(
    localMediaId(`${base}/thumbnail/send-queue.localhost/abc?width=800&height=600`),
    'abc'
  );
  assert.equal(localMediaId(`${base}/download/example.org/abc`), undefined);
  assert.equal(localMediaId(`${base}/download/send-queue.localhost.example.org/abc`), undefined);
  assert.equal(localMediaId('https://example.org/elsewhere/send-queue.localhost/abc'), undefined);
});
