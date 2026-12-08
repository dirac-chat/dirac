import test from 'node:test';
import assert from 'node:assert/strict';
import { createHueQueue, HUE_RETRY_DELAYS_MS } from './pictureHueQueue';

/** A clock whose timers run when the test moves it. */
const fakeClock = () => {
  let now = 0;
  let timers: { at: number; run: () => void }[] = [];
  return {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => {
      timers.push({ at: now + ms, run });
    },
    advance: (ms: number) => {
      now += ms;
      const due = timers.filter((timer) => timer.at <= now);
      timers = timers.filter((timer) => timer.at > now);
      due.forEach((timer) => timer.run());
    },
  };
};

const settle = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Moves the clock through every retry wait, letting each read finish. */
const waitEveryRetry = (clock: ReturnType<typeof fakeClock>) =>
  HUE_RETRY_DELAYS_MS.reduce(
    (before, delay) =>
      before.then(() => {
        clock.advance(delay);
        return settle();
      }),
    Promise.resolve() as Promise<unknown>
  );

const setup = (answers: boolean[]) => {
  const clock = fakeClock();
  const reads: string[] = [];
  const queue = createHueQueue<{ key: string }>(
    async (job) => {
      reads.push(job.key);
      return answers.shift() ?? true;
    },
    (run) => run(),
    6,
    clock
  );
  return { clock, reads, queue };
};

test('a picture asked for many times is read once at a time', async () => {
  const { reads, queue } = setup([true]);
  queue.request({ key: 'a' });
  queue.request({ key: 'a' });
  await settle();
  assert.deepEqual(reads, ['a']);
  // Asked for again once its hue is gone from the store (the store keeps
  // the most recent ones): it is read again, never left uncolored.
  queue.request({ key: 'a' });
  await settle();
  assert.deepEqual(reads, ['a', 'a']);
});

test('a picture whose read failed is tried again after a while, a bounded number of times', async () => {
  const { clock, reads, queue } = setup([false, false, false, false]);
  queue.request({ key: 'a' });
  await settle();
  assert.equal(reads.length, 1);
  // Asked for again at once (another name with that picture): it waits.
  queue.request({ key: 'a' });
  await settle();
  assert.equal(reads.length, 1);
  await waitEveryRetry(clock);
  assert.equal(reads.length, 1 + HUE_RETRY_DELAYS_MS.length, 'tried again after each wait');
  clock.advance(60 * 60_000);
  await settle();
  assert.equal(reads.length, 1 + HUE_RETRY_DELAYS_MS.length, 'then it stops');
});

test('after a brief outage, the next try reads the picture', async () => {
  const { clock, reads, queue } = setup([false, true]);
  queue.request({ key: 'a' });
  await settle();
  clock.advance(HUE_RETRY_DELAYS_MS[0]);
  await settle();
  assert.deepEqual(reads, ['a', 'a']);
  clock.advance(60 * 60_000);
  await settle();
  assert.equal(reads.length, 2, 'read once it worked');
});

test('a picture given up on starts over when asked for later', async () => {
  const { clock, reads, queue } = setup(HUE_RETRY_DELAYS_MS.map(() => false).concat([false]));
  queue.request({ key: 'a' });
  await settle();
  await waitEveryRetry(clock);
  const before = reads.length;
  queue.request({ key: 'a' });
  await settle();
  assert.equal(reads.length, before, 'not right after giving up');
  clock.advance(HUE_RETRY_DELAYS_MS[HUE_RETRY_DELAYS_MS.length - 1]);
  queue.request({ key: 'a' });
  await settle();
  assert.equal(reads.length, before + 1, 'asked for later, it is read');
});

test('a dropped picture is not tried again', async () => {
  const { clock, reads, queue } = setup([false]);
  queue.request({ key: 'ended\na' });
  await settle();
  queue.drop((key) => key.startsWith('ended\n'));
  clock.advance(60 * 60_000);
  await settle();
  assert.equal(reads.length, 1);
});

test('a picture being read when its sign-in ended is not tried again', async () => {
  const clock = fakeClock();
  const reads: string[] = [];
  let fail: (error: Error) => void = () => undefined;
  const queue = createHueQueue<{ key: string }>(
    (job) => {
      reads.push(job.key);
      return new Promise<boolean>((_, reject) => {
        fail = reject;
      });
    },
    (run) => run(),
    6,
    clock
  );
  queue.request({ key: 'ended\na' });
  await settle();
  queue.drop((key) => key.startsWith('ended\n'));
  // The session shuts down under the read.
  fail(new Error('Avatar session ended'));
  await settle();
  clock.advance(60 * 60_000);
  await settle();
  assert.equal(reads.length, 1);
});
