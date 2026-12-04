import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSsoHistory,
  finishSsoDeparture,
  leaveAuthHistory,
  noteSsoDeparture,
  revalidateRestoredSso,
  takeSsoReturnPath,
} from './authHistory';

const tab = (t: TestContext) => {
  const storage = new Map<string, string>();
  let reloaded = 0;
  let traversed = 0;
  const history = {
    state: {} as Record<string, unknown>,
    length: 1,
    replaceState(state: Record<string, unknown>) {
      this.state = state;
    },
    go(delta: number) {
      traversed += delta;
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      history,
      location: {
        reload: () => {
          reloaded += 1;
        },
      },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  return { history, reloaded: () => reloaded, traversed: () => traversed };
};

const restored = { persisted: true } as PageTransitionEvent;

test('a persisted signed-in page does not reload', (t) => {
  const window = tab(t);
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
});

test('password login works after Back cancels SSO and leaves a provider forward entry', (t) => {
  const window = tab(t);
  noteSsoDeparture('canceled');
  window.history.length += 1;
  revalidateRestoredSso(restored);
  finishSsoDeparture();
  let opened = false;
  leaveAuthHistory(() => {
    opened = true;
  });
  assert.equal(window.traversed(), 0);
  assert.equal(window.reloaded(), 0);
  assert.equal(opened, true);
});

test('the completed SSO attempt revalidates its own auth entry and restores its event link once', (t) => {
  const window = tab(t);
  const event = '/home/room/!talk:example.org/$event/';
  noteSsoDeparture('original');
  const departure = window.history.state;
  window.history.state = {};
  finishSsoDeparture('original', event);
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
  assert.equal(takeSsoReturnPath(), undefined);
  window.history.state = departure;
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 1);
  assert.equal(takeSsoReturnPath(), event);
  assert.equal(takeSsoReturnPath(), undefined);
});

test('an unrelated token cannot use a previous SSO departure', (t) => {
  const window = tab(t);
  noteSsoDeparture('one');
  finishSsoDeparture('another', '/home/');
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
  assert.equal(takeSsoReturnPath(), undefined);
});

test('sign-out removes any completed SSO return path from the previous session', (t) => {
  const window = tab(t);
  noteSsoDeparture('original');
  finishSsoDeparture('original', '/home/');
  clearSsoHistory();
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
  assert.equal(takeSsoReturnPath(), undefined);
});
