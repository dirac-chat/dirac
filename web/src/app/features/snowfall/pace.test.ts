import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pace } from './pace';

/** Runs it for so long, on a machine that needs `cost` for all and shows a frame every `frame`. */
const run = (pace: Pace, seconds: number, cost: number, frame = 0, whole = 0) => {
  let changes = 0;
  for (let time = 0; time < seconds * 1000; ) {
    const every = pace.every('calm');
    const since = Math.max(every, frame);
    time += since;
    if (whole) pace.took(whole);
    if (pace.note(cost * pace.share, since, every, false, time)) changes += 1;
  }
  return changes;
};

test('a quick machine keeps all of the snow', () => {
  const pace = new Pace(false, 2);
  assert.ok(pace.every('wild') < pace.every('windy'), 'powder is drawn more often');
  assert.ok(pace.every('windy') < pace.every('calm'), 'and so is a gust');
  assert.equal(run(pace, 120, 0.8), 0);
  assert.deepEqual([pace.share, pace.scale], [1, 2]);
  assert.equal(new Pace(false, 1).scale, 1, 'never finer than the screen');
});

test('it takes less where a frame costs too much, until it does not', () => {
  const pace = new Pace(false, 2);
  run(pace, 60, 8);
  assert.ok(pace.share <= 0.35 && pace.share > 0, `${pace.share}`);
  const slowest = new Pace(false, 2);
  run(slowest, 20, 60);
  assert.equal(slowest.share, 0, 'and none in the end');
});

test('what the browser adds to a frame counts, but not one long frame of the page', () => {
  const pace = new Pace(false, 2);
  run(pace, 20, 0.5, 0, 12);
  assert.ok(pace.share < 0.5 && pace.share > 0, `${pace.share}`);
  const other = new Pace(false, 2);
  for (let frame = 0; frame < 400; frame += 1) {
    other.took(frame % 5 === 0 ? 90 : 3);
    other.note(0.5, 33, 33, false, frame * 33);
  }
  assert.equal(other.share, 1);
});

test('it takes less where frames keep coming late, not for one busy moment', () => {
  const busy = new Pace(false, 2);
  run(busy, 1.6, 0.5, 100);
  run(busy, 20, 0.5);
  assert.equal(busy.share, 1);
  const slow = new Pace(false, 2);
  run(slow, 20, 0.5, 100);
  assert.ok(slow.share < 0.5, `${slow.share}`);
});

test('something else that moves is not its fault', () => {
  const pace = new Pace(false, 2);
  for (let frame = 0; frame < 400; frame += 1) pace.note(0.5, 100, 50, true, frame * 100);
  assert.equal(pace.share, 1);
});

test('it tries more again after a while, and less often each time that was too much', () => {
  // Half of the flakes is too much here, a third is not.
  const pace = new Pace(false, 2);
  const minutes = Array.from({ length: 12 }, () => run(pace, 60, 8));
  assert.ok(minutes[0] > 3, `${minutes}`);
  assert.ok(
    minutes.slice(1).some((changes) => changes > 0),
    'it tried'
  );
  assert.ok(minutes.slice(6).reduce((sum, changes) => sum + changes, 0) <= 3, `${minutes}`);

  const well = new Pace(false, 2);
  run(well, 10, 8);
  assert.ok(well.share < 1);
  run(well, 60, 0.5);
  assert.equal(well.share, 1, 'back to all of it once the machine is free');
});

test('where none fell it tries a few again after a rest', () => {
  const pace = new Pace(false, 2);
  run(pace, 20, 60);
  assert.equal(pace.share, 0);
  pace.again(21_000);
  assert.equal(pace.share, 0, 'not at once');
  pace.again(20 * 60_000);
  assert.ok(pace.share > 0);
});

test('a phone or a battery begins with less and never takes more', () => {
  const pace = new Pace(true, 3);
  const { share } = pace;
  assert.ok(share < 1 && share > 0.4 && pace.scale < 2);
  run(pace, 300, 0.1);
  assert.equal(pace.share, share);
  const laptop = new Pace(false, 2);
  laptop.spare(true);
  assert.equal(laptop.share, pace.share);
  laptop.spare(false);
  run(laptop, 120, 0.5);
  assert.equal(laptop.share, 1, 'plugged in again');
});
