import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { CHECK_MS, RETRY_MS, RETURN_MS, dueAfter, watchMembership } from './useCheckMembership';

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
    const stop = watchMembership(
      async () => {
        checks += 1;
      },
      shown as unknown as Document,
      dueAfter(CHECK_MS)
    );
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

    // Back in front, long overdue: checked at once, then on the timer again.
    shown.show(true);
    mock.timers.tick(0);
    assert.equal(checks, 3);
    await settle();
    // Switching away and back right after an answer asks nothing more.
    shown.show(false);
    shown.show(true);
    mock.timers.tick(0);
    await settle();
    assert.equal(checks, 3);
    mock.timers.tick(CHECK_MS - 1);
    await settle();
    assert.equal(checks, 3);
    mock.timers.tick(1);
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

test('going from room to room does not put the check off, nor ask more often', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const checked: string[] = [];
    const due = dueAfter(CHECK_MS);
    const shown = page(true);
    // Another room each minute, for an hour.
    for (let minute = 0; minute < 60; minute += 1) {
      const stop = watchMembership(
        async () => {
          checked.push(`room ${minute}`);
        },
        shown as unknown as Document,
        due
      );
      mock.timers.tick(60_000);
      await settle();
      stop();
    }
    assert.deepEqual(
      checked,
      [9, 19, 29, 39, 49, 59].map((minute) => `room ${minute}`)
    );
  } finally {
    mock.timers.reset();
  }
});

test('a check that failed is made again sooner', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let checks = 0;
    const stop = watchMembership(
      async () => {
        checks += 1;
        if (checks === 1) throw new Error('the homeserver did not answer');
      },
      page(true) as unknown as Document,
      dueAfter(CHECK_MS)
    );
    mock.timers.tick(CHECK_MS);
    await settle();
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(checks, 2);
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(checks, 2);
    stop();
  } finally {
    mock.timers.reset();
  }
});

test('coming back to the app checks the room at once, unless it just was', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let checks = 0;
    const shown = page(true);
    const stop = watchMembership(
      async () => {
        checks += 1;
      },
      shown as unknown as Document,
      dueAfter(CHECK_MS)
    );
    const back = async () => {
      shown.show(false);
      shown.show(true);
      mock.timers.tick(0);
      await settle();
    };
    // The room was only just opened.
    mock.timers.tick(RETURN_MS - 1);
    await back();
    assert.equal(checks, 0);
    mock.timers.tick(1);
    await back();
    assert.equal(checks, 1);
    // Back and forth right after an answer.
    mock.timers.tick(RETURN_MS - 1);
    await back();
    await back();
    assert.equal(checks, 1);
    mock.timers.tick(1);
    await back();
    assert.equal(checks, 2);
    // The next one is ten minutes after that answer.
    mock.timers.tick(CHECK_MS - 1);
    await settle();
    assert.equal(checks, 2);
    mock.timers.tick(1);
    await settle();
    assert.equal(checks, 3);
    stop();
  } finally {
    mock.timers.reset();
  }
});

test('a room opened during a check takes over when the next one is due', async () => {
  for (const [answered, wait] of [
    [false, RETRY_MS],
    [true, CHECK_MS],
  ] as const) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      let checks = 0;
      let settled = () => {};
      const due = dueAfter(CHECK_MS);
      const shown = page(true) as unknown as Document;
      const leave = watchMembership(
        () =>
          new Promise<void>((resolve, reject) => {
            settled = answered ? resolve : () => reject(new Error('refused'));
          }),
        shown,
        due
      );
      mock.timers.tick(CHECK_MS);
      leave();
      const stop = watchMembership(
        async () => {
          checks += 1;
        },
        shown,
        due
      );
      mock.timers.tick(5000);
      settled();
      await settle();
      mock.timers.tick(wait - 1);
      await settle();
      assert.equal(checks, 0);
      mock.timers.tick(1);
      await settle();
      assert.equal(checks, 1);
      stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('the next check waits for the answer to the one before', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let checks = 0;
    let answer = () => {};
    const shown = page(true);
    const stop = watchMembership(
      () => {
        checks += 1;
        return new Promise<void>((resolve) => {
          answer = resolve;
        });
      },
      shown as unknown as Document,
      dueAfter(CHECK_MS)
    );
    mock.timers.tick(CHECK_MS);
    assert.equal(checks, 1);

    // A slow homeserver: no second check while the first is unanswered,
    // not on the timer nor on coming back to the front.
    mock.timers.tick(CHECK_MS * 5);
    shown.show(false);
    shown.show(true);
    mock.timers.tick(0);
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
