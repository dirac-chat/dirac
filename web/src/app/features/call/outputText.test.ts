import test from 'node:test';
import assert from 'node:assert/strict';
import { outputName } from './outputText';

test('an output is named by its kind, and a Bluetooth headset by its own name', () => {
  assert.equal(outputName({ kind: 'earpiece' }), 'Earpiece');
  assert.equal(outputName({ kind: 'bluetooth' }), 'Bluetooth headset');
  assert.equal(outputName({ kind: 'bluetooth', name: 'Buds' }), 'Buds (Bluetooth)');
  // Android names a wired one after the phone or the plug.
  assert.equal(outputName({ kind: 'wired', name: 'h2w' }), 'Wired headphones');
});
