import test from 'node:test';
import assert from 'node:assert/strict';
import { dropUnsentSearches, keepUnsentSearch, unsentSearch } from './unsentSearch';

test('what is unsent stays at its place, and is forgotten once it is sent', () => {
  keepUnsentSearch('@a:x', 'one', { text: 'half a word' });
  keepUnsentSearch('@a:x', 'two', { text: '', draft: 'has=image' });
  assert.deepEqual(unsentSearch('@a:x', 'one'), { text: 'half a word' });
  assert.deepEqual(unsentSearch('@a:x', 'two'), { text: '', draft: 'has=image' });
  assert.equal(unsentSearch('@b:x', 'one'), undefined);
  keepUnsentSearch('@a:x', 'one');
  assert.equal(unsentSearch('@a:x', 'one'), undefined);
  assert.ok(unsentSearch('@a:x', 'two'));
});

test('an account removed leaves nothing it did not send', () => {
  keepUnsentSearch('@a:x', 'one', { text: 'mine' });
  keepUnsentSearch('@a:xy', 'one', { text: 'theirs' });
  dropUnsentSearches('@a:x');
  assert.equal(unsentSearch('@a:x', 'one'), undefined);
  assert.deepEqual(unsentSearch('@a:xy', 'one'), { text: 'theirs' });
});
