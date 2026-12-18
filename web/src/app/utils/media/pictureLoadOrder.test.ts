import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOAD_HOLD_MAX_MS,
  awaitPictureTurn,
  pictureLoadStarted,
  queueReduction,
} from './pictureLoadOrder';

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 120);
  });

test('reduced copies wait for every picture load on screen to end, then go one at a time', async () => {
  const order: string[] = [];
  let running = 0;
  let most = 0;
  const task = (name: string) => async () => {
    running += 1;
    most = Math.max(most, running);
    order.push(`start ${name}`);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    order.push(`end ${name}`);
    running -= 1;
  };

  const first = pictureLoadStarted();
  const second = pictureLoadStarted();
  queueReduction(task('a'));
  queueReduction(task('b'));
  await settle();
  assert.deepEqual(order, [], 'nothing is reduced while pictures load');

  first();
  await settle();
  assert.deepEqual(order, [], 'one load is still under way');

  second();
  // Ending twice changes nothing.
  second();
  await settle();
  await settle();
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b']);
  assert.equal(most, 1);
});

test('a reduction cancelled before its turn is never made', async () => {
  const made: string[] = [];
  const load = pictureLoadStarted();
  const cancel = queueReduction(async () => {
    made.push('cancelled');
  });
  queueReduction(async () => {
    made.push('kept');
  });
  cancel();
  load();
  await settle();
  await settle();
  assert.deepEqual(made, ['kept']);
});

test('a load that starts between two reductions holds the rest back', async () => {
  const made: string[] = [];
  let load: (() => void) | undefined;
  queueReduction(async () => {
    made.push('first');
    load = pictureLoadStarted();
  });
  queueReduction(async () => {
    made.push('second');
  });
  await settle();
  await settle();
  assert.deepEqual(made, ['first']);
  load?.();
  await settle();
  assert.deepEqual(made, ['first', 'second']);
});

test('a failed reduction does not stop the ones after it', async () => {
  const made: string[] = [];
  queueReduction(async () => {
    throw new Error('not reducible');
  });
  queueReduction(async () => {
    made.push('next');
  });
  await settle();
  await settle();
  assert.deepEqual(made, ['next']);
});

test('a load off screen holds no reduced copy back', async () => {
  const made: string[] = [];
  const offScreen = pictureLoadStarted(false);
  queueReduction(async () => {
    made.push('made');
  });
  await settle();
  await settle();
  assert.deepEqual(made, ['made']);
  offScreen();
});

test('a picture near the screen loads once those on screen have', async () => {
  const turns: string[] = [];
  const first = pictureLoadStarted();
  const second = pictureLoadStarted(true);
  awaitPictureTurn(() => turns.push('near'));
  await settle();
  assert.deepEqual(turns, [], 'pictures on screen are loading');
  first();
  await settle();
  assert.deepEqual(turns, [], 'one on screen is still loading');
  second();
  await settle();
  assert.deepEqual(turns, ['near']);
});

test('a load off screen holds no turn back, and a turn given up never comes', async () => {
  const turns: string[] = [];
  const offScreen = pictureLoadStarted(false);
  const giveUp = awaitPictureTurn(() => turns.push('given up'));
  awaitPictureTurn(() => turns.push('kept'));
  giveUp();
  await settle();
  assert.deepEqual(turns, ['kept']);
  offScreen();
});

test('a stalled load holds reduced copies back only for a while', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const made: string[] = [];
  pictureLoadStarted();
  queueReduction(async () => {
    made.push('made');
  });
  t.mock.timers.tick(LOAD_HOLD_MAX_MS - 1);
  t.mock.timers.tick(100);
  assert.deepEqual(made, []);
  t.mock.timers.tick(LOAD_HOLD_MAX_MS);
  // The idle wait (a timer without requestIdleCallback), then the task.
  t.mock.timers.tick(100);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(made, ['made']);
});
