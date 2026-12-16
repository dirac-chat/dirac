import test from 'node:test';
import assert from 'node:assert/strict';
import { movedOrder } from './accountOrder';

test('movedOrder', async (t) => {
  const order = ['@a:x', '@b:x', '@c:x'];

  await t.test('puts an account just above another', () => {
    assert.deepEqual(movedOrder(order, '@c:x', '@a:x'), ['@c:x', '@a:x', '@b:x']);
    assert.deepEqual(movedOrder(order, '@a:x', '@c:x'), ['@b:x', '@a:x', '@c:x']);
  });

  await t.test('puts an account at the end without one to go above', () => {
    assert.deepEqual(movedOrder(order, '@a:x', undefined), ['@b:x', '@c:x', '@a:x']);
  });

  await t.test('moves nothing where nothing changes or an account is unknown', () => {
    assert.equal(movedOrder(order, '@a:x', '@b:x'), undefined);
    assert.equal(movedOrder(order, '@c:x', undefined), undefined);
    assert.equal(movedOrder(order, '@b:x', '@b:x'), undefined);
    assert.equal(movedOrder(order, '@z:x', '@a:x'), undefined);
    assert.equal(movedOrder(order, '@a:x', '@z:x'), undefined);
    assert.equal(movedOrder(order, 42, '@a:x'), undefined);
  });
});
