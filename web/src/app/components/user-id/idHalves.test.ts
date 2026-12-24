import assert from 'node:assert/strict';
import test from 'node:test';
import { idHalves } from './idHalves';

test('the homeserver of an ID is never cut', () => {
  assert.deepEqual(idHalves('@ada:one.example'), ['@ada', ':one.example']);
  assert.deepEqual(idHalves('@a_long_bridged_person_1234567890:example.org'), [
    '@a_long_bridged_person_1234567890',
    ':example.org',
  ]);
});

test('of a long homeserver the end is kept', () => {
  const [start, end] = idHalves('@ada:matrix.of-a-very-long-name.somewhere.example');
  assert.equal(start + end, '@ada:matrix.of-a-very-long-name.somewhere.example');
  assert.equal(end.length, 22);
  assert.ok(end.endsWith('.example'));
});

test('what is no ID is shown all the same', () => {
  assert.equal(idHalves('nobody').join(''), 'nobody');
  assert.equal(idHalves('').join(''), '');
});
