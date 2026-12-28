import assert from 'node:assert/strict';
import { test } from 'node:test';
import { givesUpAfter } from './givesUp';

const clock = () => {
  let at = 1_000;
  let next: { ms: number; act: () => void } | undefined;
  let failed = 0;
  givesUpAfter(
    30_000,
    () => {
      failed += 1;
    },
    (ms, act) => {
      next = { ms, act };
    },
    () => at
  );
  return {
    /** The timer that waits runs, this much late. */
    run: (late = 0) => {
      const { ms, act } = next!;
      next = undefined;
      at += ms + late;
      act();
    },
    waits: () => next?.ms,
    failed: () => failed,
  };
};

test('a try that does not connect in time is given up', () => {
  const one = clock();
  assert.equal(one.waits(), 30_000);
  one.run(300);
  assert.equal(one.failed(), 1);
  assert.equal(one.waits(), undefined);
});

test('a page that stood still hears its news first', () => {
  const one = clock();
  one.run(60_000);
  assert.equal(one.failed(), 0);
  assert.equal(one.waits(), 5_000);
  // It stands still again.
  one.run(60_000);
  assert.equal(one.failed(), 0);
  one.run();
  assert.equal(one.failed(), 1);
});
