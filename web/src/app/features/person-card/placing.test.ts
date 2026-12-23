import assert from 'node:assert/strict';
import test from 'node:test';
import { afterResize, placeBeside } from './placing';

const WINDOW = { width: 1200, height: 800 };
const CARD = { width: 340, height: 300 };
const pressed = (x: number, y: number) => ({ x, y, width: 40, height: 20 });

test('the card opens on the side asked for', () => {
  const at = pressed(500, 400);
  assert.deepEqual(placeBeside(at, 'Top', CARD, WINDOW), {
    left: 500,
    top: 90,
    stands: true,
  });
  assert.deepEqual(placeBeside(at, 'Bottom', CARD, WINDOW), { left: 500, top: 430, stands: false });
  assert.deepEqual(placeBeside(at, 'Left', CARD, WINDOW), { left: 150, top: 400, stands: false });
  assert.deepEqual(placeBeside(at, 'Right', CARD, WINDOW), { left: 550, top: 400, stands: false });
});

test('without room there it opens on another side, not over what was pressed', () => {
  assert.deepEqual(placeBeside(pressed(500, 100), 'Top', CARD, WINDOW), {
    left: 550,
    top: 100,
    stands: false,
  });
  assert.deepEqual(placeBeside(pressed(1100, 100), 'Top', CARD, WINDOW), {
    left: 850,
    top: 130,
    stands: false,
  });
  assert.deepEqual(placeBeside(pressed(100, 400), 'Left', CARD, WINDOW), {
    left: 150,
    top: 400,
    stands: false,
  });
});

test('it never leaves the window', () => {
  assert.deepEqual(placeBeside(pressed(1190, 790), 'Left', CARD, WINDOW), {
    left: 840,
    top: 490,
    stands: false,
  });
  assert.deepEqual(
    placeBeside(pressed(150, 150), 'Top', CARD, { width: 360, height: 200 }),
    { left: 10, top: 10, stands: true },
    'its top stays in sight in a window too small for it'
  );
});

const above = { left: 500, top: 90, stands: true };
const hanging = { left: 500, top: 90, stands: false };
const high = (height: number) => ({ ...CARD, height });

test('a banner goes up, whatever side the card is on', () => {
  const banner = { by: 53, ofBanner: 53 };
  assert.equal(afterResize(above, banner, high(353), WINDOW, false).top, 37);
  assert.equal(afterResize(hanging, banner, high(353), WINDOW, false).top, 37);
  assert.equal(afterResize(hanging, banner, high(353), WINDOW, true).top, 37);
});

test('without room above, the rest of a banner goes down', () => {
  const banner = { by: 53, ofBanner: 53 };
  assert.equal(afterResize({ ...hanging, top: 30 }, banner, high(353), WINDOW, false).top, 10);
});

test('a line that comes late moves no card over what was pressed', () => {
  const line = { by: 21, ofBanner: 0 };
  assert.equal(afterResize(above, line, high(321), WINDOW, false).top, 69);
  assert.equal(afterResize(hanging, line, high(321), WINDOW, false).top, 90);
});

test('after an act of the user its top stays, as far as the window has room', () => {
  const list = { by: 200, ofBanner: 0 };
  assert.equal(afterResize(above, list, high(500), WINDOW, true).top, 90);
  assert.equal(afterResize({ ...above, top: 400 }, list, high(500), WINDOW, true).top, 290);
});
