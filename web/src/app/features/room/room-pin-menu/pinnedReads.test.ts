import test from 'node:test';
import assert from 'node:assert/strict';
import { pinnedReader } from './pinnedReads';

const deferred = () => {
  const loads: Array<{ eventId: string; resolve: (value: string) => void }> = [];
  const load = (eventId: string) =>
    new Promise<string>((resolve) => {
      loads.push({ eventId, resolve });
    });
  return { loads, load };
};
const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

test('pins are read on their own a few at a time, each once', async () => {
  const { loads, load } = deferred();
  const reader = pinnedReader(load, 2);
  const a = reader.read('$a');
  const again = reader.read('$a');
  reader.read('$b');
  reader.read('$c');
  assert.deepEqual(
    loads.map((l) => l.eventId),
    ['$a', '$b'],
    'two at a time, and $a once for both rows'
  );
  loads[0].resolve('A');
  assert.equal(await a.result, 'A');
  assert.equal(await again.result, 'A');
  await settle();
  assert.deepEqual(
    loads.map((l) => l.eventId),
    ['$a', '$b', '$c']
  );
  // Shown again later: what was read is reused.
  assert.equal(await reader.read('$a').result, 'A');
  assert.equal(loads.length, 3);
});

test('a pin whose row left before its turn, or after the menu closed, is not read', async () => {
  const { loads, load } = deferred();
  const reader = pinnedReader(load, 1);
  reader.read('$a');
  const b = reader.read('$b');
  reader.read('$c');
  b.cancel();
  loads[0].resolve('A');
  await settle();
  assert.deepEqual(
    loads.map((l) => l.eventId),
    ['$a', '$c']
  );
  reader.read('$d');
  reader.close();
  loads[1].resolve('C');
  await settle();
  assert.equal(loads.length, 2);
});
