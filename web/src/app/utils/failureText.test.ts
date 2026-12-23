import assert from 'node:assert/strict';
import test from 'node:test';
import { failureText } from './failureText';

test('a failure is told with its reason, as one sentence', () => {
  assert.equal(
    failureText('Your vote was not sent', new Error('The homeserver cannot be reached.')),
    'Your vote was not sent: The homeserver cannot be reached.'
  );
  assert.equal(
    failureText('Your vote was not sent', new Error('You may not vote')),
    'Your vote was not sent: You may not vote.'
  );
});

test('a failure without a reason is told alone', () => {
  assert.equal(failureText('Your vote was not sent', new Error(' ')), 'Your vote was not sent.');
  assert.equal(failureText('Your vote was not sent', undefined), 'Your vote was not sent.');
});
