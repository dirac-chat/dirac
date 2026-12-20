import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { CHECK_MS, RETURN_MS, watchMembership } from './useCheckMembership';

/** Lets the answers that came in be handled. */
const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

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

test('the room on screen is checked ten minutes after each answer, and only while the app is in front', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let checks = 0;
    const shown = page(true);
    const stop = watchMembership(async () => {
      checks += 1;
    }, shown as unknown as Document);
    assert.equal(CHECK_MS, 600_000);
    mock.timers.tick(CHECK_MS);
    await settle();
    mock.timers.tick(CHECK_MS);
    await settle();
    assert.equal(checks, 2);

    // In the background: no checks at all.
    shown.show(false);
    mock.timers.tick(CHECK_MS * 10);
    await settle();
    assert.equal(checks, 2);

    // Back in front: checked at once, then on the timer again.
    shown.show(true);
    assert.equal(checks, 3);
    await settle();
    // Switching away and back right after an answer asks nothing more.
    shown.show(false);
    shown.show(true);
    await settle();
    assert.equal(checks, 3);
    mock.timers.tick(RETURN_MS);
    await settle();
    assert.equal(checks, 3);
    mock.timers.tick(CHECK_MS - RETURN_MS);
    await settle();
    assert.equal(checks, 4);

    // A room that is closed is checked no more.
    stop();
    mock.timers.tick(CHECK_MS * 10);
    await settle();
    assert.equal(checks, 4);
    assert.equal(shown.listeners.size, 0);
  } finally {
    mock.timers.reset();
  }
});

test('the next check waits for the answer to the one before', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let checks = 0;
    let answer = () => {};
    const shown = page(true);
    const stop = watchMembership(() => {
      checks += 1;
      return new Promise<void>((resolve) => {
        answer = resolve;
      });
    }, shown as unknown as Document);
    mock.timers.tick(CHECK_MS);
    assert.equal(checks, 1);

    // A slow homeserver: no second check while the first is unanswered,
    // not on the timer nor on coming back to the front.
    mock.timers.tick(CHECK_MS * 5);
    shown.show(false);
    shown.show(true);
    await settle();
    assert.equal(checks, 1);

    // The next one a full interval after the answer.
    answer();
    await settle();
    mock.timers.tick(CHECK_MS - 1);
    await settle();
    assert.equal(checks, 1);
    mock.timers.tick(1);
    assert.equal(checks, 2);
    stop();
  } finally {
    mock.timers.reset();
  }
});

test('a room opened while the app is in the background waits until it is in front', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let checks = 0;
    const hidden = page(false);
    const stop = watchMembership(async () => {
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
