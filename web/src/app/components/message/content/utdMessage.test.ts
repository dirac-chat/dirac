import assert from 'node:assert/strict';
import test from 'node:test';
import { getUtdMessage } from './utdMessage';

test('only a message whose key may still come is said to wait for it', () => {
  assert.match(getUtdMessage('unknown'), /does not yet have the room key/);
  assert.doesNotMatch(getUtdMessage('malformed'), /yet|key/);
});
