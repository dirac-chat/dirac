import { test } from 'node:test';
import assert from 'node:assert/strict';

import { localMediaId, mediaOwner, withMediaOwner, withoutMediaOwner } from './sw-local';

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

test('every media request names its account and sign-in, which the homeserver never sees', () => {
  const base = 'https://matrix.example.org/_matrix/client/v1/media';
  const local = withMediaOwner(`${base}/thumbnail/send-queue.localhost/abc?width=8`, 's2', 'in2');
  assert.equal(localMediaId(local), 'abc');
  assert.deepEqual(mediaOwner(local), { slot: 's2', signIn: 'in2' });
  assert.equal(new URL(local).searchParams.get('width'), '8');
  const remote = withMediaOwner(
    `${base}/download/example.org/abc?allow_redirect=true`,
    's2',
    'in2'
  );
  assert.deepEqual(mediaOwner(remote), { slot: 's2', signIn: 'in2' });
  assert.equal(withoutMediaOwner(remote), `${base}/download/example.org/abc?allow_redirect=true`);
  assert.deepEqual(mediaOwner(`${base}/download/example.org/abc`), {
    slot: undefined,
    signIn: undefined,
  });
});
