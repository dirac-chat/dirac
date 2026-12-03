import test from 'node:test';
import assert from 'node:assert/strict';
import { TYPING_SHOWN_MS, followTyping, nextLapse, shownTyping } from './typingShown';

test('a typing notice the homeserver never ends is shown for five seconds', () => {
  let since = followTyping(new Map(), ['@ana:example.org'], 1000);
  assert.deepEqual(shownTyping(since, ['@ana:example.org'], 1000), ['@ana:example.org']);
  assert.equal(nextLapse(since, 1000), 1000 + TYPING_SHOWN_MS);
  // The homeserver keeps saying so; the time counts from the start.
  since = followTyping(since, ['@ana:example.org'], 4000);
  assert.deepEqual(shownTyping(since, ['@ana:example.org'], 5999), ['@ana:example.org']);
  assert.deepEqual(shownTyping(since, ['@ana:example.org'], 6000), []);
  assert.equal(nextLapse(since, 6000), undefined);
});

test('someone who stopped and started again is shown again', () => {
  let since = followTyping(new Map(), ['@ana:example.org'], 0);
  since = followTyping(since, [], 7000);
  since = followTyping(since, ['@ana:example.org'], 8000);
  assert.deepEqual(shownTyping(since, ['@ana:example.org'], 12_000), ['@ana:example.org']);
});

test('each user lapses on their own time, in the order given', () => {
  let since = followTyping(new Map(), ['@ana:example.org'], 0);
  since = followTyping(since, ['@bo:example.org', '@ana:example.org'], 3000);
  const both = ['@bo:example.org', '@ana:example.org'];
  assert.deepEqual(shownTyping(since, both, 4000), both);
  assert.equal(nextLapse(since, 4000), TYPING_SHOWN_MS);
  assert.deepEqual(shownTyping(since, both, 5000), ['@bo:example.org']);
  assert.equal(nextLapse(since, 5000), 3000 + TYPING_SHOWN_MS);
});
