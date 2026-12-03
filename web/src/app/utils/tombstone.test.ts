import assert from 'node:assert/strict';
import test from 'node:test';
import { tombstoneText } from './tombstone';

test("a replaced room says so in its upgrade's words, and in none that are blank", () => {
  assert.equal(tombstoneText('We moved.', 'Other words'), 'We moved.');
  assert.equal(tombstoneText(undefined, 'We moved next door.'), 'We moved next door.');
  assert.equal(tombstoneText('  ', 'We moved next door.'), 'We moved next door.');
  assert.equal(tombstoneText(undefined, ' \n\t '), undefined);
  assert.equal(tombstoneText(undefined, 42), undefined);
  assert.equal(tombstoneText(), undefined);
});
