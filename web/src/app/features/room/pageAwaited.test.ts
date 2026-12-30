import assert from 'node:assert/strict';
import test from 'node:test';
import { AnsweredPage, pageAwaited } from './pageAwaited';

const params = { room: '!a:example.org' };
const answered = (more: Partial<AnsweredPage<typeof params>> = {}) => ({
  params,
  edge: '$old',
  askedAt: 1000,
  afterNothing: false,
  ...more,
});

test('the messages of a page are awaited until another event is the outermost', () => {
  assert.equal(pageAwaited(undefined, params, '$old', 0), false);
  assert.equal(pageAwaited(answered(), params, '$old', 0), true);
  assert.equal(pageAwaited(answered(), params, '$older', 0), false);
  assert.equal(pageAwaited(answered(), { ...params }, '$old', 0), false, 'another timeline');
  assert.equal(pageAwaited(answered({ edge: undefined }), params, undefined, 0), true);
});

test('a page that brings none is given up in the end, the next one soon', () => {
  assert.equal(pageAwaited(answered({ passed: 'soon' }), params, '$old', 0), true);
  assert.equal(pageAwaited(answered({ passed: 'all' }), params, '$old', 0), false);
  const next = { afterNothing: true };
  assert.equal(pageAwaited(answered(next), params, '$old', 0), true);
  assert.equal(pageAwaited(answered({ ...next, passed: 'soon' }), params, '$old', 0), false);
});

test('for who scrolls on, one page is asked for ahead of them, and no third', () => {
  assert.equal(pageAwaited(answered(), params, '$old', 900), true);
  assert.equal(pageAwaited(answered(), params, '$old', 1200), false);
  assert.equal(pageAwaited(answered({ afterNothing: true }), params, '$old', 1200), true);
});
