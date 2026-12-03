import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { CHECK_MS, watchMembership } from './useCheckMembership';

/** A page whose visibility the test sets. */
const page = (visible: boolean) => {
  const listeners = new Set<() => void>();
  const it = {
    visibilityState: (visible ? 'visible' : 'hidden') as DocumentVisibilityState,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    show(shown: boolean) {
      it.visibilityState = shown ? 'visible' : 'hidden';
      listeners.forEach((listener) => listener());
    },
    listeners,
  };
  return it;
};

test('the room on screen is checked every half minute, and only while the app is in front', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    let checks = 0;
    const shown = page(true);
    const stop = watchMembership(() => {
      checks += 1;
    }, shown as unknown as Document);
    assert.equal(CHECK_MS, 30_000);
    mock.timers.tick(CHECK_MS * 2);
    assert.equal(checks, 2);

    // In the background: no checks at all.
    shown.show(false);
    mock.timers.tick(CHECK_MS * 10);
    assert.equal(checks, 2);

    // Back in front: checked at once, then on the timer again.
    shown.show(true);
    assert.equal(checks, 3);
    mock.timers.tick(CHECK_MS);
    assert.equal(checks, 4);

    // A room that is closed is checked no more.
    stop();
    mock.timers.tick(CHECK_MS * 10);
    assert.equal(checks, 4);
    assert.equal(shown.listeners.size, 0);
  } finally {
    mock.timers.reset();
  }
});

test('a room opened while the app is in the background waits until it is in front', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    let checks = 0;
    const hidden = page(false);
    const stop = watchMembership(() => {
      checks += 1;
    }, hidden as unknown as Document);
    mock.timers.tick(CHECK_MS * 5);
    assert.equal(checks, 0);
    hidden.show(true);
    assert.equal(checks, 1);
    stop();
  } finally {
    mock.timers.reset();
  }
});
