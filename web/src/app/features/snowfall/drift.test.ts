import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Chance, chanceOf } from './chance';
import { Crumb, Drift, STEP, Shape } from './drift';

const BOX: Shape = { width: 600, corner: 8, most: 22, bare: 0.4 };
const massOf = (crumbs: Crumb[]) => crumbs.reduce((sum, { size }) => sum + size, 0);
const highest = (drift: Drift) => Math.max(...drift.high);
/** Lets so much snow fall on all of it, and lie. */
const snow = (drift: Drift, chance: Chance, seconds: number) => {
  for (let step = 0; step < seconds * 10; step += 1) {
    for (let flake = 0; flake < 4; flake += 1) {
      drift.land(chance() * drift.edge.width, 14);
    }
    drift.settle(0.1);
  }
};

test('snow stays where it lands', () => {
  const drift = new Drift(BOX, 1);
  assert.equal(drift.mass, 0);
  drift.land(300, 20);
  assert.ok(Math.abs(drift.mass - 20) < 0.5, `${drift.mass}`);
  assert.ok(drift.at(300) > 0);
  assert.equal(drift.at(200), 0);
  drift.land(-40, 20);
  drift.land(700, 20);
  assert.ok(Math.abs(drift.mass - 20) < 0.5, 'nothing beside the edge');
  assert.equal(drift.at(700), -Infinity);
});

test('however long it snows, it lies no higher than its limit, and unevenly', () => {
  const drift = new Drift(BOX, 1);
  snow(drift, chanceOf(3), 240);
  assert.ok(highest(drift) <= BOX.most * 1.15, `${highest(drift)}`);
  assert.ok(highest(drift) > BOX.most * 0.5, 'it grew');
  assert.ok(drift.mass <= drift.room * 1.15, `${drift.mass} of ${drift.room}`);
  const middle = Array.from(drift.high).slice(30, -30);
  assert.ok(Math.max(...middle) - Math.min(...middle) > 3, 'hills, not a bar');
});

test('every edge has hills of its own, the same each time', () => {
  const full = (seed: number) => {
    const drift = new Drift(BOX, seed);
    drift.fill(1);
    return Array.from(drift.high);
  };
  assert.deepEqual(full(1), full(1));
  assert.notDeepEqual(full(1), full(2));
});

test('what is too steep slumps until it holds', () => {
  const drift = new Drift(BOX, 1);
  drift.high[150] = 20;
  const { mass } = drift;
  for (let step = 0; step < 100 && !drift.settle(0.1); step += 1);
  for (let index = 100; index < 200; index += 1) {
    const slope = Math.abs(drift.high[index + 1] - drift.high[index]) / STEP;
    assert.ok(slope <= 0.86, `${slope} at ${index}`);
  }
  assert.ok(drift.high[150] < 12, 'lower');
  assert.ok(drift.high[145] > 0, 'and wider');
  assert.ok(drift.mass <= mass + 0.01 && drift.mass > mass * 0.7, 'none is made of nothing');
});

test('it comes to rest, and then nothing changes any more', () => {
  const drift = new Drift(BOX, 1);
  drift.fill(0.8);
  let steps = 0;
  while (!drift.settle(0.1) && steps < 2000) steps += 1;
  assert.ok(steps < 2000, 'never at rest');
  const { version } = drift;
  assert.ok(drift.settle(0.1));
  assert.equal(drift.version, version, 'nor is it drawn again');
});

test('it falls off the rounded corners and keeps clear of words', () => {
  const low = [{ from: 200, to: 300, room: 2 }];
  const drift = new Drift({ ...BOX, corner: 12, low }, 1);
  drift.fill(1);
  assert.equal(drift.high[0], 0);
  assert.equal(drift.high[drift.high.length - 1], 0);
  for (let x = 200; x <= 300; x += STEP) assert.ok(drift.high[x / STEP] <= 2, `at ${x}`);
  assert.ok(drift.high[400 / STEP] > 4);
});

test('a box that gets narrower loses what lay past its end, and no more', () => {
  const drift = new Drift(BOX, 1);
  drift.fill(1);
  const { mass, high: before } = drift;
  const crumbs = drift.fit({ ...BOX, width: 400 });
  assert.ok(crumbs.length > 0);
  assert.ok(crumbs.every(({ x }) => x > 400));
  assert.ok(massOf(crumbs) <= mass - drift.mass);
  assert.deepEqual(drift.high, before.slice(0, 400 / STEP + 1), 'the rest is still there');
  assert.deepEqual(drift.fit({ ...BOX, width: 400 }), [], 'the same box again');
});

test('when its left end moves, the snow stays where it lies', () => {
  const drift = new Drift(BOX, 1);
  drift.land(300, 20);
  drift.fit({ ...BOX, width: 500 }, 100);
  assert.ok(drift.at(200) > 0);
  assert.equal(drift.at(300), 0);
});

test('a box that gets wider has snow on all of it', () => {
  const drift = new Drift(BOX, 1);
  assert.deepEqual(drift.fit({ ...BOX, width: 700 }), []);
  assert.equal(drift.mass, 0, 'none where there was none');
  drift.fill(0.8);
  drift.fit({ ...BOX, width: 1200 });
  assert.ok(Math.abs(drift.mass / drift.room - 0.8) < 0.05, `${drift.mass / drift.room}`);
  assert.ok(drift.at(1000) > 2);
});

test('shaking takes a share of it, in few pieces of a bounded size', () => {
  const chance = chanceOf(5);
  const drift = new Drift(BOX, 1);
  drift.fill(1);
  const { mass } = drift;
  const crumbs = drift.shake(0.1, chance, 24);
  assert.ok(crumbs.length > 0 && crumbs.length <= 24);
  assert.ok(crumbs.every(({ size }) => size > 0 && size < 24));
  assert.ok(Math.abs(mass - drift.mass - massOf(crumbs)) < 1, 'what falls is what is missing');
  assert.deepEqual(new Drift(BOX, 1).shake(1, chance), [], 'none from a bare edge');

  const there = drift.shake(0.5, chance, 24, 100, 160);
  assert.ok(there.every(({ x }) => x > 95 && x < 165));
  drift.shake(1, chance, 16);
  assert.equal(drift.mass, 0, 'all of it, when the edge is gone');
});

test('it melts away within seconds', () => {
  const drift = new Drift(BOX, 1);
  drift.fill(1);
  let before = drift.mass;
  for (let step = 0; step < 45; step += 1) {
    drift.settle(0.1, 0.4);
    assert.ok(drift.mass <= before, 'never more');
    if (step === 10) assert.ok(drift.mass > 0, 'not at once');
    before = drift.mass;
  }
  assert.equal(drift.mass, 0);
});
