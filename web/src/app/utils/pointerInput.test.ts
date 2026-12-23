import assert from 'node:assert/strict';
import test from 'node:test';
import { pointerInputOf } from './pointerInput';

const event = (type: string, pointerType: string, buttons = 0) => ({ type, pointerType, buttons });

test('a finger touches and a mouse or trackpad points', () => {
  assert.equal(pointerInputOf(event('pointerdown', 'touch', 1)), 'touch');
  assert.equal(pointerInputOf(event('pointermove', 'mouse')), 'mouse');
  assert.equal(pointerInputOf(event('pointerdown', 'mouse', 1)), 'mouse');
});

test('a pen points only where it hovers', () => {
  assert.equal(pointerInputOf(event('pointermove', 'pen')), 'mouse');
  assert.equal(pointerInputOf(event('pointermove', 'pen', 1)), undefined);
  assert.equal(pointerInputOf(event('pointerdown', 'pen', 1)), undefined);
});
