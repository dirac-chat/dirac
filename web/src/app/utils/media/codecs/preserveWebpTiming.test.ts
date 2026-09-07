import assert from 'node:assert/strict';
import test from 'node:test';
import { preserveWebpTiming } from './preserveWebpTiming';

test('repairs encoder timing without modifying source bytes or frame payloads', () => {
  const bytes = new Uint8Array(12 + 3 * 24);
  const view = new DataView(bytes.buffer);
  [12, 36, 60].forEach((offset) => {
    bytes.set(new TextEncoder().encode('ANMF'), offset);
    view.setUint32(offset + 4, 16, true);
    bytes[offset + 20] = 65;
  });
  const result = preserveWebpTiming(bytes, [40, 90, 170]);
  assert.deepEqual([result[32], result[56], result[80]], [40, 90, 170]);
  assert.equal(bytes[80], 65);
  assert.throws(() => preserveWebpTiming(bytes, [40, 90]), /sequence/);
  assert.throws(() => preserveWebpTiming(bytes, [40, 90, 0]), /timing/);
});
