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

test('only an answer, and a call that reloads it, carry one', () => {
  assert.equal(lastData({ status: AsyncStatus.Idle }), undefined);
  assert.equal(lastData({ status: AsyncStatus.Error, error: new Error('unreachable') }), undefined);
  assert.equal(lastData({ status: AsyncStatus.Loading }), undefined);
  const data = ['#a:example.org'];
  assert.equal(lastData({ status: AsyncStatus.Success, data }), data);
  assert.equal(lastData({ status: AsyncStatus.Loading, previous: data }), data);
  // An answer that is empty or false is still an answer.
  assert.equal(lastData({ status: AsyncStatus.Success, data: false }), false);
  assert.equal(lastData({ status: AsyncStatus.Loading, previous: 0 }), 0);
});

test('an error, and the call after it, still carry the last answer', () => {
  const failed: AsyncState<string[], Error> = {
    status: AsyncStatus.Error,
    error: new Error('unreachable'),
    previous: ['#a:example.org'],
  };
  assert.deepEqual(lastData(failed), ['#a:example.org']);
  const again = nextAsyncState(failed, { status: AsyncStatus.Loading });
  assert.deepEqual(lastData(again), ['#a:example.org']);
  assert.equal(lastData({ status: AsyncStatus.Error, error: 'odd', previous: false }), false);
});

test('an answer, an error or a reset replaces the state as it is', () => {
  const answered: AsyncState<string, Error> = { status: AsyncStatus.Success, data: 'old' };
  const states: AsyncState<string, Error>[] = [
    { status: AsyncStatus.Success, data: 'new' },
    { status: AsyncStatus.Error, error: new Error('unreachable') },
    { status: AsyncStatus.Idle },
  ];
  states.forEach((next) => {
    assert.equal(nextAsyncState(answered, next), next);
    assert.equal(nextAsyncState(answered, next, false), next);
  });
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
