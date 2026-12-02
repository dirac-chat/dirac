import { test } from 'node:test';
import assert from 'node:assert/strict';

import { localMediaAccount, localMediaId, withLocalMediaAccount } from './sw-local';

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

test('a queued file names the account it belongs to', () => {
  const base = 'https://matrix.example.org/_matrix/client/v1/media';
  const local = withLocalMediaAccount(`${base}/thumbnail/send-queue.localhost/abc?width=8`, 's2');
  assert.equal(localMediaId(local), 'abc');
  assert.equal(localMediaAccount(local), 's2');
  assert.equal(new URL(local).searchParams.get('width'), '8');
  // Other media is left alone.
  const remote = `${base}/download/example.org/abc`;
  assert.equal(withLocalMediaAccount(remote, 's2'), remote);
  assert.equal(localMediaAccount(remote), undefined);
});
