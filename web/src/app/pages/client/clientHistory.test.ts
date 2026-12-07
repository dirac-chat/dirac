import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { markClientEntry } from './clientHistory';

const historyWith = (t: TestContext, state: Record<string, unknown> | null) => {
  const history = {
    state,
    replaceState(replacement: Record<string, unknown>) {
      this.state = replacement;
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { history, sessionStorage: { getItem: () => null } },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  return history;
};

test('a signed-in entry with an invalid router index starts at index zero', (t) => {
  const history = historyWith(t, null);
  [undefined, null, Number.NaN].forEach((idx) => {
    history.state = { idx, key: 'room-list' };
    markClientEntry();
    assert.deepEqual(history.state, {
      idx: 0,
      key: 'room-list',
      __diracClientGeneration: 0,
    });
  });
});

test('marking the signed-in entry preserves its existing router index', (t) => {
  const history = historyWith(t, { idx: 3, key: 'room' });
  markClientEntry();
  assert.deepEqual(history.state, { idx: 3, key: 'room', __diracClientGeneration: 0 });
});
