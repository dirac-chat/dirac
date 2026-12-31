import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Arrangement, Rect, gridOf, largeOf, pairOf } from './layout';

const WINDOWS = [
  [374, 640],
  [328, 520],
  [560, 300],
  [390, 290],
  [900, 700],
];

const inside = ({ rects, height }: Arrangement, width: number) =>
  rects.every(
    (one) =>
      one.left >= -0.01 &&
      one.top >= -0.01 &&
      one.left + one.width <= width + 0.01 &&
      one.top + one.height <= height + 0.01
  );
const apart = (a: Rect, b: Rect) =>
  a.left + a.width <= b.left + 0.01 ||
  b.left + b.width <= a.left + 0.01 ||
  a.top + a.height <= b.top + 0.01 ||
  b.top + b.height <= a.top + 0.01;

test('every tile has a place of its own, inside the stage', () => {
  WINDOWS.forEach(([width, height]) => {
    for (let count = 0; count <= 40; count += 1) {
      [gridOf(count, width, height), largeOf(count, width, height)].forEach((all) => {
        assert.equal(all.rects.length, count);
        assert.ok(inside(all, width), `${count} in ${width} by ${height}`);
        all.rects.forEach((one, index) =>
          all.rects.slice(index + 1).forEach((other) => assert.ok(apart(one, other)))
        );
      });
    }
  });
});

test('a dozen fit on a phone without scrolling', () => {
  const { rects, height } = gridOf(12, 374, 640);
  assert.equal(height, 640);
  rects.forEach((one) => assert.ok(Math.min(one.width, one.height) >= 96));
});

test('of two arrangements that are close, the one with the wider tiles', () => {
  const { rects } = gridOf(12, 395, 690);
  assert.equal(rects[0].top, rects[1].top);
  assert.ok(rects[2].top > rects[1].top, 'two in a row');
});

test('alone, one fills the stage', () => {
  WINDOWS.forEach(([width, height]) =>
    assert.deepEqual(gridOf(1, width, height).rects, [{ left: 0, top: 0, width, height }])
  );
});

test('the order goes along the rows', () => {
  const { rects } = gridOf(5, 374, 640);
  rects.slice(1).forEach((one, index) => {
    const before = rects[index];
    assert.ok(one.top > before.top || (one.top === before.top && one.left > before.left));
  });
});

test('of two, the other fills the stage and one’s own lies in its corner', () => {
  const [other, own] = pairOf(374, 640).rects;
  assert.deepEqual(other, { left: 0, top: 0, width: 374, height: 640 });
  assert.ok(own.left + own.width < 374 && own.top + own.height < 640);
  // Above a keyboard it lies sideways where it has no room upright.
  const [, low] = pairOf(337, 173, false).rects;
  assert.ok(low.width > low.height && low.top >= 0 && low.top + low.height <= 173);
});

test('a stage lower than a tile has whole ones, as high as it is', () => {
  [56, 72, 95].forEach((height) => {
    [2, 3, 4, 7].forEach((count) => {
      const all = gridOf(count, 740, height);
      assert.equal(all.height, height, `${count} at ${height} are not scrolled to`);
      assert.ok(inside(all, 740));
      if (count < 5) assert.equal(largeOf(count, 740, height).height, height);
    });
    // More than fit are scrolled to; the first row is whole.
    const { rects } = gridOf(40, 740, height);
    assert.ok(rects[0].top >= 0 && rects[0].top + rects[0].height <= height + 0.01);
    const [, own] = pairOf(740, height).rects;
    assert.ok(own.top >= 0 && own.top + own.height <= height && own.height >= 44);
  });
});

test('a stage that has no size yet has no tiles', () => {
  assert.deepEqual(gridOf(3, 0, 0), { rects: [], height: 0 });
});
