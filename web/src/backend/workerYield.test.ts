import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkerYield, letOlderWorkerStop } from './workerYield';
import { SENDING_LOCK } from './workerControl';

/** Web Locks with one name, as far as the workers and the tabs use them. */
const fakeLocks = () => {
  type Ask = { shared: boolean; grant: () => Promise<unknown>; fail: (error: Error) => void };
  let held: Ask[] = [];
  const waiting: Ask[] = [];
  const start = (ask: Ask) => {
    held.push(ask);
    ask.grant().finally(() => {
      held = held.filter((other) => other !== ask);
      // eslint-disable-next-line no-use-before-define
      next();
    });
  };
  const next = () => {
    const [first] = waiting;
    if (!first || (held.length > 0 && !(first.shared && held[0].shared))) return;
    waiting.shift();
    start(first);
    next();
  };
  const request = (name: string, ...rest: unknown[]) => {
    assert.equal(name, SENDING_LOCK);
    const run = rest.pop() as () => unknown;
    const options = (rest[0] ?? {}) as { mode?: string; steal?: boolean };
    return new Promise((resolve, reject) => {
      const ask: Ask = {
        shared: options.mode === 'shared',
        grant: async () => {
          await undefined;
          resolve(await run());
        },
        fail: reject,
      };
      if (options.steal) {
        held.forEach((other) =>
          other.fail(Object.assign(new Error('stolen'), { name: 'AbortError' }))
        );
        held = [];
        waiting.unshift(ask);
      } else waiting.push(ask);
      next();
    });
  };
  return { request } as unknown as LockManager;
};

const settled = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
const forever = () =>
  new Promise(() => {
    // Held for good.
  });

const worker = (locks: LockManager | undefined) => {
  const told: string[] = [];
  let stops = 0;
  const yielding = new WorkerYield<string>({
    locks,
    tellNewer: (message) => told.push(...Object.keys(message)),
    stop: () => {
      stops += 1;
    },
  });
  return { yielding, told, stops: () => stops };
};

test('a worker waits for a call and for what the tabs have in hand', async () => {
  const locks = fakeLocks();
  let sent = () => {};
  const held = new Promise<void>((resolve) => {
    sent = resolve;
  });
  locks.request(SENDING_LOCK, { mode: 'shared' }, () => held);
  await settled();
  const { yielding, told, stops } = worker(locks);
  yielding.hold('tab');
  yielding.supersede();
  assert.deepEqual(told, ['waitsForCall']);
  yielding.release('tab');
  await settled();
  assert.equal(stops(), 0, 'the message is still in hand');
  sent();
  await settled();
  assert.equal(stops(), 1);
});

test('a worker the tabs left does not wait for what they have in hand for the next one', async () => {
  const locks = fakeLocks();
  locks.request(SENDING_LOCK, { mode: 'shared' }, forever);
  await settled();
  const waiting = worker(locks);
  waiting.yielding.supersede();
  await settled();
  assert.equal(waiting.stops(), 0);
  waiting.yielding.left();
  assert.equal(waiting.stops(), 1);

  // The usual order: the hub stopped before the newer account worker is there.
  const later = worker(locks);
  later.yielding.hold('a tab that began a call as it moved');
  later.yielding.left();
  assert.equal(later.stops(), 0, 'it stops for the newer build, not before');
  later.yielding.supersede();
  later.yielding.supersede(true);
  assert.equal(later.stops(), 1);
});

test('a newer worker frees an older one, of a build that waits for the tabs that left it', async () => {
  const locks = fakeLocks();
  let taken = false;
  locks.request(SENDING_LOCK, { mode: 'shared' }, forever).catch(() => {
    taken = true;
  });
  await settled();
  const older = worker(locks);
  older.yielding.supersede();
  await settled();
  assert.equal(older.stops(), 0);
  letOlderWorkerStop(locks);
  await settled();
  assert.equal(older.stops(), 1);
  assert.equal(taken, true, 'the tab hears of it, and asks again');
});

test('a worker that stopped no longer says that it waits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const locks = fakeLocks();
  locks.request(SENDING_LOCK, { mode: 'shared' }, forever);
  const waiting = worker(locks);
  waiting.yielding.supersede();
  t.mock.timers.tick(1_000);
  assert.deepEqual(waiting.told, ['waitsForSends'], 'said while it waits');

  const left = worker(locks);
  left.yielding.supersede();
  left.yielding.left();
  const replaced = worker(locks);
  replaced.yielding.supersede();
  replaced.yielding.supersede(true);
  t.mock.timers.tick(5_000);
  assert.deepEqual([left.stops(), replaced.stops()], [1, 1]);
  assert.deepEqual([left.told, replaced.told], [[], []]);
});
