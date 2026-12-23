import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chanceOf, rolling, seedOf } from './chance';
import { SNOWFALL_KEY, createChoice } from './choice';
import { Drift } from './drift';
import { outlineOf } from './outline';
import { isSolid, leftOf } from './panels';

const device = () => {
  const stored = new Map<string, string>();
  const shared = { stored, broken: false };
  const tabs: ((key: string | null) => void)[] = [];
  const open = () => {
    let calls = 0;
    const own: { run: (key: string | null) => void } = { run: () => {} };
    const choice = createChoice({
      storage: () => ({
        getItem: (key) => {
          if (shared.broken) throw new Error('no storage');
          return stored.get(key) ?? null;
        },
        setItem: (key, value) => {
          if (shared.broken) throw new Error('no storage');
          stored.set(key, value);
          tabs.filter((tab) => tab !== own.run).forEach((tab) => tab(key));
        },
      }),
      onStored: (run) => {
        own.run = run;
        tabs.push(run);
      },
    });
    const stop = choice.subscribe(() => {
      calls += 1;
    });
    return { ...choice, stop, calls: () => calls };
  };
  return { shared, open };
};

test('it snows until somebody turns it off, and the device remembers', () => {
  const { shared, open } = device();
  const choice = open();
  assert.equal(choice.get(), true);
  choice.turn(false);
  assert.equal(choice.get(), false);
  assert.equal(shared.stored.get(SNOWFALL_KEY), 'off');
  assert.equal(open().get(), false, 'after a restart');
  choice.turn(true);
  assert.equal(open().get(), true);
});

test('every tab follows, and is told once', () => {
  const { open } = device();
  const one = open();
  const other = open();
  one.turn(false);
  assert.deepEqual([one.get(), other.get()], [false, false]);
  assert.deepEqual([one.calls(), other.calls()], [1, 1]);
  one.turn(false);
  assert.equal(other.calls(), 1);
  other.stop();
  one.turn(true);
  assert.equal(other.calls(), 1);
});

test('where nothing can be stored it is kept for as long as the page is open', () => {
  const { shared, open } = device();
  shared.broken = true;
  const choice = open();
  assert.equal(choice.get(), true);
  choice.turn(false);
  assert.equal(choice.get(), false);
});

test('chance is even, and the same for the same seed', () => {
  const chance = chanceOf(9);
  const all = Array.from({ length: 4000 }, chance);
  assert.ok(all.every((one) => one >= 0 && one < 1));
  assert.ok(Math.abs(all.reduce((sum, one) => sum + one, 0) / 4000 - 0.5) < 0.03);
  const again = chanceOf(9);
  assert.deepEqual(all.slice(0, 5), [again(), again(), again(), again(), again()]);
  assert.notEqual(seedOf('card:$one:0'), seedOf('card:$one:1'));
});

test('hills are soft', () => {
  for (let x = 0; x < 600; x += 1) {
    const [here, there] = [rolling(3, x, 74), rolling(3, x + 1, 74)];
    assert.ok(here >= 0 && here <= 1);
    assert.ok(Math.abs(here - there) < 0.04);
  }
});

test('a heap is drawn from the first to the last of its snow, and a bare edge not at all', () => {
  const drift = new Drift({ width: 300, corner: 8, most: 12, bare: -0.4 }, 7);
  assert.deepEqual(outlineOf(drift, 2, 7), { back: '', front: '' });
  drift.fill(1);
  const { back, front } = outlineOf(drift, 2, 7);
  assert.ok(back.split('M').length > 2, 'some heaps with bare places between them');
  assert.equal(back.split('M').length, front.split('M').length);
  const numbers = Array.from(back.matchAll(/[MQL ](-?[\d.]+)/g), ([, one]) => Number(one));
  assert.ok(
    numbers.every((one) => one >= -13 && one <= 300),
    'within its box'
  );
  assert.ok(back.length < 4000, `${back.length} letters`);
});

test('of a panel only what others leave is painted', () => {
  const page = { left: 300, top: 0, right: 1000, bottom: 800 };
  const header = { left: 300, top: 0, right: 1000, bottom: 60 };
  const members = { left: 800, top: 60, right: 1000, bottom: 800 };
  assert.deepEqual(leftOf(page, []), page);
  assert.deepEqual(leftOf(page, [header]), { ...page, top: 60 });
  assert.deepEqual(leftOf(page, [header, members]), { ...page, top: 60, right: 800 });
  assert.equal(leftOf(page, [page]), undefined);
  assert.equal(leftOf(page, [{ ...page, right: 998 }]), undefined, 'a line is no panel');
});

test('only a color that hides what is behind it is solid', () => {
  assert.ok(isSolid('rgb(30, 30, 30)'));
  assert.ok(isSolid('color(srgb 0.1 0.2 0.3)'));
  assert.ok(!isSolid('rgba(0, 0, 0, 0)'));
  assert.ok(!isSolid('rgba(30, 30, 30, 0.5)'));
  assert.ok(!isSolid('transparent'));
  assert.ok(!isSolid('color(srgb 0.1 0.2 0.3 / 0.5)'));
});
