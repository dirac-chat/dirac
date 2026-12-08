import test from 'node:test';
import assert from 'node:assert/strict';
import type { IndexState, IndexedRoom } from '../../../backend/protocol.gen';
import { historyFilling, resultCountText } from './useMessageSearch';

test('the count is the rows loaded, with a plus while more can load', () => {
  assert.equal(resultCountText(20, true), '20+ total results');
  assert.equal(resultCountText(1, true), '1+ total results');
  // The end is reached: exact.
  assert.equal(resultCountText(23, false), '23 total results');
  assert.equal(resultCountText(1, false), '1 total result');
  assert.equal(resultCountText(0, false), '0 total results');
});

test('a count never goes down as pages load', () => {
  // Pages of visible rows, the last one emptied by rows Dirac drops.
  const pages = [20, 20, 0];
  let loaded = 0;
  let previous = -1;
  pages.forEach((rows, i) => {
    loaded += rows;
    const more = i < pages.length - 1;
    const shown = Number.parseInt(resultCountText(loaded, more), 10);
    assert.ok(shown >= previous, `${shown} after ${previous}`);
    previous = shown;
  });
  assert.equal(resultCountText(loaded, false), '40 total results');
});

const room = (roomId: string, history: IndexedRoom['history']): IndexedRoom =>
  ({ roomId, history, messages: 1, picked: history !== 'notPicked' } as unknown as IndexedRoom);
const state = (...rooms: IndexedRoom[]): IndexState =>
  ({ enabled: true, roomsKnown: true, rooms } as unknown as IndexState);

test('history is still filling only for a room searched that is fetched or retried', () => {
  const index = state(
    room('!fetching:x', 'fetching'),
    room('!retrying:x', 'retrying'),
    room('!done:x', 'complete'),
    room('!unpicked:x', 'notPicked')
  );
  assert.equal(historyFilling(index, ['!fetching:x']), true);
  assert.equal(historyFilling(index, ['!retrying:x', '!done:x']), true);
  assert.equal(historyFilling(index, ['!done:x', '!unpicked:x']), false);
  assert.equal(historyFilling(index, ['!other:x']), false);
  assert.equal(historyFilling(undefined, ['!fetching:x']), false);
});
