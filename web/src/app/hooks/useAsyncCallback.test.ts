import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncState, AsyncStatus, lastData, nextAsyncState } from './useAsyncCallback';

test('a call made again carries the last answer while it is on its way', () => {
  let state: AsyncState<string[], Error> = { status: AsyncStatus.Idle };
  state = nextAsyncState(state, { status: AsyncStatus.Loading });
  assert.equal(lastData(state), undefined, 'a first call has nothing to keep');
  state = nextAsyncState(state, { status: AsyncStatus.Success, data: ['#a:example.org'] });
  state = nextAsyncState(state, { status: AsyncStatus.Loading });
  assert.deepEqual(state, { status: AsyncStatus.Loading, previous: ['#a:example.org'] });
  // A second reload before the first answered still keeps it.
  state = nextAsyncState(state, { status: AsyncStatus.Loading });
  assert.deepEqual(lastData(state), ['#a:example.org']);
  state = nextAsyncState(state, { status: AsyncStatus.Success, data: [] });
  assert.deepEqual(lastData(state), []);
});

test("a call of another room or account starts without the last one's answer", () => {
  const answered: AsyncState<string[], Error> = {
    status: AsyncStatus.Success,
    data: ['#a:example.org'],
  };
  assert.deepEqual(nextAsyncState(answered, { status: AsyncStatus.Loading }, false), {
    status: AsyncStatus.Loading,
    previous: undefined,
  });
});
