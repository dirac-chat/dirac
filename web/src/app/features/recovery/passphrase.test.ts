import assert from 'node:assert/strict';
import test from 'node:test';
import { chosenPassphrase } from './passphrase';

test('a passphrase is taken as typed, and none when the field is empty', () => {
  assert.equal(chosenPassphrase(undefined), undefined);
  assert.equal(chosenPassphrase(''), undefined);
  assert.equal(chosenPassphrase(' copper kettle '), ' copper kettle ');
});

test('a passphrase of only spaces is refused', () => {
  assert.throws(() => chosenPassphrase('   '), /only spaces/);
  assert.throws(() => chosenPassphrase('\t '), /only spaces/);
});
