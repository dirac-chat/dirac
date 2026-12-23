import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSsoHistory,
  finishSsoDeparture,
  leaveAuthHistory,
  noteSsoDeparture,
  revalidateRestoredSso,
  ssoDeparture,
  takeSsoReturnPath,
} from './authHistory';

const tab = (t: TestContext) => {
  const storage = new Map<string, string>();
  const events = new EventTarget();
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
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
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
  return {
    history,
    pop: () => events.dispatchEvent(new Event('popstate')),
    reloaded: () => reloaded,
    traversed: () => traversed,
  };
};

const restored = { persisted: true } as PageTransitionEvent;

test('a persisted signed-in page does not reload', (t) => {
  const window = tab(t);
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
});

test('Back from the provider leaves the sign-on awaited: Forward leads to it again', (t) => {
  tab(t);
  noteSsoDeparture('left', 'example.org');
  revalidateRestoredSso(restored);
  assert.deepEqual(ssoDeparture(), { attempt: 'left', server: 'example.org' });
  // Signed in some other way: it is over.
  finishSsoDeparture();
  assert.equal(ssoDeparture(), undefined);
});

test('password login works after Back from SSO and leaves a provider forward entry', (t) => {
  const window = tab(t);
  noteSsoDeparture('left', 'example.org');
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

test('a stalled sign-in rewind opens the client once and removes its pop listener', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = tab(t);
  window.history.state = { __diracAuthDepth: 8 };
  let opened = 0;
  leaveAuthHistory(() => {
    opened += 1;
  });
  assert.equal(window.traversed(), -7);
  assert.equal(opened, 0);
  t.mock.timers.tick(500);
  assert.equal(opened, 1);
  window.pop();
  t.mock.timers.tick(500);
  assert.equal(opened, 1);
});

test('a completed sign-in rewind opens the client once and cancels the fallback', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = tab(t);
  window.history.state = { __diracAuthDepth: 2 };
  let opened = 0;
  leaveAuthHistory(() => {
    opened += 1;
  });
  assert.equal(window.traversed(), -1);
  window.pop();
  assert.equal(opened, 0);
  t.mock.timers.tick(0);
  assert.equal(opened, 1);
  t.mock.timers.tick(500);
  assert.equal(opened, 1);
});

test('the completed SSO attempt revalidates its own auth entry and restores its event link once', (t) => {
  const window = tab(t);
  const event = '/home/room/!talk:example.org/$event/';
  noteSsoDeparture('original', 'example.org');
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
  noteSsoDeparture('one', 'example.org');
  finishSsoDeparture('another', '/home/');
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
  assert.equal(takeSsoReturnPath(), undefined);
});

test('sign-out removes any completed SSO return path from the previous session', (t) => {
  const window = tab(t);
  noteSsoDeparture('original', 'example.org');
  finishSsoDeparture('original', '/home/');
  clearSsoHistory();
  revalidateRestoredSso(restored);
  assert.equal(window.reloaded(), 0);
  assert.equal(takeSsoReturnPath(), undefined);
});
