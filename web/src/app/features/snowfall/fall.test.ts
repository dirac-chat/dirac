import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chanceOf } from './chance';
import { FAR, Fall, Ground, MIDDLE, NEAR } from './fall';
import { Powder } from './powder';
import { Weather } from './weather';

const OPEN: Ground = { takes: () => false, quiet: () => false };

const snowfall = (most = 1400) => {
  const chance = chanceOf(11);
  const weather = new Weather(chance);
  const fall = new Fall(most, chance);
  fall.resize(1280, 800);
  const run = (seconds: number, wanted: number, ground = OPEN) => {
    for (let step = 0; step < seconds * 30; step += 1) {
      weather.step(1 / 30, 1280);
      fall.step(1 / 30, weather, [], wanted, ground);
    }
  };
  return { fall, weather, run, chance };
};
const all = (fall: Fall) => Array.from({ length: fall.count }, (_, index) => index);

test('the number of flakes goes by the window, and has a limit', () => {
  const { fall } = snowfall();
  const usual = fall.wanted(1);
  assert.ok(usual > 500 && usual < 800, `${usual}`);
  assert.ok(Math.abs(fall.wanted(0.5) - usual / 2) <= 1);
  assert.equal(fall.wanted(0), 0);
  fall.resize(8000, 5000);
  assert.equal(fall.wanted(1), 1400);
  fall.resize(390, 780);
  assert.ok(fall.wanted(1) >= 200, 'plenty on a phone too');
});

test('in a window of another size the snow is all over it at once', () => {
  const { fall } = snowfall();
  while (fall.count < 400) fall.add(true);
  fall.resize(2560, 1440);
  assert.ok(all(fall).some((index) => fall.x[index] > 2400 && fall.y[index] > 700));
  fall.resize(800, 400);
  assert.ok(all(fall).every((index) => fall.x[index] < 900 && fall.y[index] <= 400));
});

test('there are never more flakes than were asked for', () => {
  const { fall } = snowfall(50);
  for (let count = 0; count < 80; count += 1) fall.add();
  assert.equal(fall.count, 50);
});

test('it snows in three depths, the far ones small and slow', () => {
  const { fall, run } = snowfall();
  while (fall.count < 600) fall.add(true);
  const depth = (wanted: number) => all(fall).filter((index) => fall.depth[index] === wanted);
  assert.ok(depth(FAR).length > depth(NEAR).length * 5);
  assert.ok(depth(MIDDLE).length > depth(NEAR).length * 5);
  assert.ok(depth(NEAR).length > 5);
  const size = (index: number) => fall.size[index];
  assert.ok(Math.max(...depth(FAR).map(size)) < Math.max(...depth(MIDDLE).map(size)));
  assert.ok(Math.max(...depth(MIDDLE).map(size)) < Math.min(...depth(NEAR).map(size)));
  const before = Array.from(fall.y);
  run(0.5, 600);
  const speed = (index: number) => fall.y[index] - before[index];
  const mean = (depths: number[]) => {
    const fell = depths.map(speed).filter((by) => by > 0);
    return fell.reduce((sum, by) => sum + by, 0) / fell.length;
  };
  assert.ok(mean(depth(FAR)) < mean(depth(MIDDLE)));
  assert.ok(mean(depth(MIDDLE)) < mean(depth(NEAR)));
});

test('flakes that are gone begin again above, and go once fewer are wanted', () => {
  const { fall, run } = snowfall();
  while (fall.count < 300) fall.add(true);
  run(40, 300);
  assert.equal(fall.count, 300);
  all(fall).forEach((index) => {
    assert.ok(fall.x[index] > -95 && fall.x[index] < 1375, `x ${fall.x[index]}`);
    assert.ok(fall.y[index] > -141 && fall.y[index] < 830, `y ${fall.y[index]}`);
  });
  run(90, 0);
  assert.equal(fall.count, 0);
});

test('only what falls in the middle lies down, and behind words flakes are gone', () => {
  const { fall, run } = snowfall();
  while (fall.count < 400) fall.add(true);
  const landed: number[] = [];
  run(20, 400, {
    takes: (x, above, y, size) => {
      if (above > 400 || y < 400) return false;
      landed.push(size);
      return true;
    },
    quiet: (x) => x < 640,
  });
  assert.ok(landed.length > 100);
  assert.ok(landed.every((size) => size > 1 && size < 7));
  all(fall).forEach((index) => {
    // The large ones in front fade more slowly.
    const from = fall.depth[index] === NEAR ? 200 : 60;
    if (fall.x[index] < 590 && fall.y[index] > from) assert.ok(fall.shown[index] < 0.15);
    if (fall.x[index] > 690 && fall.y[index] > from) assert.ok(fall.shown[index] > 0.85);
  });
});

test('more of them come down where fewer words stand', () => {
  const { fall } = snowfall();
  fall.crowded = Array.from({ length: 40 }, (_, strip) => (strip < 20 ? 0.8 : 0.1));
  while (fall.count < 1400) fall.add();
  const free = all(fall).filter((index) => fall.x[index] > 640).length;
  assert.ok(free > 850 && free < 1200, `${free} of 1400`);
});

test('a gust comes now and then, runs through and is over', () => {
  const weather = new Weather(chanceOf(2));
  let blowing = 0;
  let gusts = 0;
  let before = false;
  for (let step = 0; step < 30 * 600; step += 1) {
    weather.step(1 / 30, 1280);
    const now = weather.gustAt(640) !== 0;
    assert.ok(Math.abs(weather.gustAt(640)) <= 1);
    assert.ok(Math.abs(weather.at(640, 300)) < 170);
    if (now) blowing += 1;
    if (now && !before) gusts += 1;
    before = now;
  }
  assert.ok(gusts >= 7 && gusts <= 20, `${gusts} in ten minutes`);
  assert.ok(blowing / (30 * 600) < 0.12, 'mostly it is calm');
});

test('loose powder is bounded, falls on, and lies down or leaves the window', () => {
  const chance = chanceOf(4);
  const weather = new Weather(chance);
  const powder = new Powder(20, chance);
  for (let count = 0; count < 30; count += 1) powder.add(count * 10, 100, 0, -80, 8);
  assert.equal(powder.count, 20);
  let taken = 0;
  let sum = 0;
  const ground: Ground = {
    takes: (x, above, y, size) => {
      if (above > 500 || y < 500 || x > 100) return false;
      taken += 1;
      sum += size;
      return true;
    },
    quiet: () => false,
  };
  for (let step = 0; step < 30 * 20 && powder.count > 0; step += 1) {
    powder.step(1 / 30, weather, 800, ground);
  }
  assert.equal(powder.count, 0);
  assert.ok(taken > 3 && taken < 18, `${taken}`);
  assert.equal(sum, taken * -8, 'crumbs tell their size as what they are');
});
