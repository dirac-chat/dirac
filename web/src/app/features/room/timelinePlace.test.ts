import assert from 'node:assert/strict';
import test from 'node:test';
import { TimelinePlace, isTooLate, spaceAtRest } from './timelinePlace';

test('no space is left below the newest row', () => {
  assert.equal(spaceAtRest(4200, 0, 60), 0);
  assert.equal(spaceAtRest(-300, 0, 60), 0);
});

test('the rows that left keep their height below, others get an estimate', () => {
  assert.equal(spaceAtRest(4200, 80, 60), 4200);
  assert.equal(spaceAtRest(-300, 80, 60), 4800);
  assert.equal(spaceAtRest(0, 10, 60), 600);
  // Not the room of a whole history.
  assert.equal(spaceAtRest(0, 5000, 60), 9600);
});

test('a position from before the view was moved is told from one after it', () => {
  // Older messages joined above, on the way up.
  const up = { from: 220, to: 5820, turned: 0, way: -1 };
  assert.ok(isTooLate(180, up, 9000));
  assert.ok(!isTooLate(5780, up, 9000));
  // Messages left above, on the way down.
  const down = { from: 5000, to: 1100, turned: 0, way: 1 };
  assert.ok(isTooLate(5040, down, 9000));
  assert.ok(!isTooLate(1140, down, 9000));
});

test('a quick scroll back to near where the view was before is no late position', () => {
  const down = { from: 5000, to: 1100, turned: 3000, way: 1 };
  assert.ok(!isTooLate(4100, down, 9000));
  assert.ok(isTooLate(8000, down, 9000));
  // Still gliding after a turn from before the move.
  assert.ok(!isTooLate(4100, { ...down, turned: 0 }, 9000));
  // At the end of the rows both come to the same.
  assert.ok(!isTooLate(6000, { ...down, turned: 6000 }, 6000));
});

/** A view of 500 px counted from the bottom, and a row in it, as far as `TimelinePlace` looks at them. */
const fromBottom = (rows: number, up: number) => {
  const state = { rows, up, rowToEnd: 0 };
  const scroll = {
    clientHeight: 500,
    get scrollHeight() {
      return state.rows;
    },
    get scrollTop() {
      return -state.up;
    },
    getBoundingClientRect: () => ({ top: 0 }),
    addEventListener: () => undefined,
  };
  const content = { getBoundingClientRect: () => ({ bottom: 500 + state.up }) };
  const row = { getBoundingClientRect: () => ({ top: 500 + state.up - state.rowToEnd }) };
  const place = new TimelinePlace(true);
  place.attach(scroll as unknown as HTMLElement, content as unknown as HTMLElement);
  return { state, place, row: row as unknown as HTMLElement };
};

test('counted from the bottom, a row moves by what changed below it, not by scrolling', () => {
  const { state, place, row } = fromBottom(5000, 1500);
  state.rowToEnd = 1900;
  const then = place.of(row);
  assert.equal(then.top, 100);
  Object.assign(state, { rowToEnd: 2100, rows: 5200, up: 1700 });
  assert.equal(place.movedSince(then, row), -200);
});

test('rows so much shorter that the browser moved the view to their end count as they show', () => {
  const { state, place, row } = fromBottom(5000, 4000);
  state.rowToEnd = 4400;
  const then = place.of(row);
  // The view was 4000 px up; now it can be 1000 px up at most.
  Object.assign(state, { rowToEnd: 1300, rows: 1500, up: 1000 });
  assert.equal(place.movedSince(then, row), place.of(row).top - then.top);
});

test('a view pulled beyond its rows and coming back is not taken for shorter rows', () => {
  const { state, place, row } = fromBottom(1500, 1050);
  state.rowToEnd = 1400;
  const then = place.of(row);
  state.up = 1020;
  assert.equal(place.movedSince(then, row), 0);
});

test('a view moved twice is known to be told late, from before either move', () => {
  const { window: realWindow, requestAnimationFrame: ask, cancelAnimationFrame: take } = globalThis;
  let waiting: (() => void)[] = [];
  Object.assign(globalThis, {
    window: globalThis,
    requestAnimationFrame: (act: () => void) => waiting.push(act),
    cancelAnimationFrame: (id: number) => {
      waiting[id - 1] = () => undefined;
    },
  });
  const frame = () => {
    const now = waiting;
    waiting = [];
    now.forEach((act) => act());
  };
  try {
    [
      { first: 300, frames: 0, second: 0 },
      { first: 300, frames: 0, second: 40 },
      { first: 300, frames: 0, second: 150 },
      { first: 300, frames: 0, second: 250 },
      { first: 300, frames: 2, second: 40 },
      { first: 300, frames: 2, second: 250 },
      { first: 600, frames: 2, second: 250 },
      { first: 900, frames: 2, second: 300 },
    ].forEach(({ first, frames, second }) => {
      const what = `${first} px, ${frames} frames, ${second} px`;
      waiting = [];
      let height = 1600;
      let at = 1000;
      let told: number | undefined;
      const scroll = Object.assign(new EventTarget(), {
        clientHeight: 600,
        scrollTo: ({ top }: { top: number }) => {
          told = undefined;
          at = Math.min(height - 600, top);
        },
      });
      Object.defineProperty(scroll, 'scrollHeight', { get: () => height });
      Object.defineProperty(scroll, 'scrollTop', { get: () => told ?? at });
      const place = new TimelinePlace(false, true);
      const element = scroll as unknown as HTMLElement;
      place.attach(element, element);
      const wheel = (deltaY: number) =>
        scroll.dispatchEvent(Object.assign(new Event('wheel'), { deltaY }));
      wheel(100);
      height += first;
      place.toEnd();
      const between = at;
      for (let n = 0; n < frames; n += 1) frame();
      height += second;
      place.toEnd();
      assert.equal(at, height - 600);
      assert.ok(!place.late, `${what}: told right`);
      told = 1000;
      assert.ok(place.late, `${what}: told from before the first`);
      told = between;
      // A little way off is told as it is.
      if (second >= 200) assert.ok(place.late, `${what}: told from before the second`);
      // A turn of the wheel up is none.
      told = at - 120;
      wheel(-120);
      assert.ok(!place.late, `${what}: scrolled up`);
    });
  } finally {
    Object.assign(globalThis, {
      window: realWindow,
      requestAnimationFrame: ask,
      cancelAnimationFrame: take,
    });
  }
});
