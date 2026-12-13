import assert from 'node:assert/strict';
import test from 'node:test';
import { knownQrLogin, rememberQrLogin } from './qrLoginKnown';

const MINUTE = 60_000;

test('what a homeserver offers is known for ten minutes, for that homeserver', () => {
  rememberQrLogin('one.example', { show: true }, 0);
  assert.deepEqual(knownQrLogin('one.example', 9 * MINUTE), { show: true });
  assert.equal(knownQrLogin('two.example', 9 * MINUTE), undefined);
  assert.equal(knownQrLogin('one.example', 10 * MINUTE), undefined);
});

test('a homeserver that offers none, or could not say, is asked again', () => {
  rememberQrLogin('none.example', undefined, 0);
  assert.equal(knownQrLogin('none.example', 1), undefined);
});
