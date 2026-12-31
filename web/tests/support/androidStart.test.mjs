import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertNeverBlack, comingRecording, gapFrames } from './androidStart.mjs';
import { wrongFrames } from './x11Frames.mjs';

const PIXELS = 3000;
const LIGHT = [243, 243, 243];
const DARK = [28, 28, 28];

/** A launcher: bright above, nearly black below, as Android's pictures are. */
const launcher = (at) => (at < PIXELS * 0.4 ? [235, 160, 175] : [12, 12, 22]);

/**
 * A frame of the launcher with a window of `color` over the middle `size` of
 * it, `alpha` drawn.
 */
const frame = (color = LIGHT, size = 0, alpha = 1) => {
  const rgb = Buffer.alloc(PIXELS * 3);
  for (let at = 0; at < PIXELS; at += 1) {
    const inside = Math.abs(at - PIXELS / 2) < (PIXELS * size) / 2;
    launcher(at).forEach((value, i) => {
      rgb[at * 3 + i] = inside ? value * (1 - alpha) + color[i] * alpha : value;
    });
  }
  return rgb;
};

const record = (...rgbs) => rgbs.map((rgb, i) => ({ t: i * 20, rgb }));

const fadingIn = (color) =>
  [0.1, 0.3, 0.5, 0.7, 0.9].map((alpha) => frame(color, 0.7 + alpha * 0.3, alpha));

/** What the check goes by, the frames out of the theme with their times in `frames`. */
const said = (frames, expected) => {
  const recording = comingRecording(frames, expected);
  return {
    ...recording,
    wrong: wrongFrames(recording, expected).map((f) => recording.mappedAfter + f.t),
  };
};

[
  { theme: 'light', own: LIGHT, other: DARK },
  { theme: 'dark', own: DARK, other: LIGHT },
].forEach(({ theme, own, other }) => {
  test(`a ${theme} window fading in over the launcher is in its theme all along`, () => {
    const start = said(record(frame(), frame(), ...fadingIn(own), frame(own, 1)), theme);
    assert.deepEqual(start.wrong, []);
    assert.ok(start.covered);
    assertNeverBlack(start, theme);
  });

  test(`a ${theme} start whose window fades in in the other theme is found`, () => {
    const start = said(record(frame(), ...fadingIn(other), frame(own, 1), frame(own, 1)), theme);
    assert.ok(start.wrong.length > 0);
  });

  test(`a ${theme} start with one frame of the other theme is found`, () => {
    const start = said(
      record(frame(), ...fadingIn(own), frame(own, 1), frame(other, 1), frame(own, 1)),
      theme
    );
    assert.deepEqual(start.wrong, [140]);
  });

  test(`a ${theme} app that is in the other theme throughout is found`, () => {
    const start = said(record(frame(), ...fadingIn(other), frame(other, 1)), theme);
    assert.ok(start.wrong.length > 0);
  });

  test(`one black frame of a ${theme} start is found, before and after the app covers`, () => {
    const black = frame([0, 0, 0], 1);
    const after = said(record(frame(), frame(own, 1), black, frame(own, 1)), theme);
    assert.throws(() => assertNeverBlack(after, theme), /black in 1 frames, 20 to 20 ms/);
    const before = said(record(frame(), black, frame(own, 1)), theme);
    assert.throws(() => assertNeverBlack(before, theme), /black in 1 frames, 0 to 0 ms/);
  });
});

test('the launcher between two windows is counted, and is no other theme', () => {
  const start = said(
    record(frame(), frame(DARK, 1), frame(), frame(DARK, 0.2, 0.5), frame(DARK, 1)),
    'dark'
  );
  assert.deepEqual(start.wrong, []);
  assert.equal(start.launcherAgain, 2);
});

test('a window that slides in over the wallpaper is no other theme', () => {
  [
    { theme: 'dark', own: DARK, other: LIGHT, wallpaper: [235, 160, 175], icon: [40, 40, 45] },
    { theme: 'light', own: LIGHT, other: DARK, wallpaper: [110, 60, 150], icon: [240, 240, 240] },
  ].forEach(({ theme, own, other, wallpaper, icon }) => {
    // `shown` of the window, from the left; an icon hides every fourth part.
    const home = (icons, color = own, shown = 0) => {
      const rgb = Buffer.alloc(PIXELS * 3);
      for (let at = 0; at < PIXELS; at += 1) {
        const behind = icons && at % 12 < 3 ? icon : wallpaper;
        Buffer.from(at < PIXELS * shown ? color : behind).copy(rgb, at * 3);
      }
      return rgb;
    };
    const slide = (color) => [0.3, 0.5, 0.8].map((shown) => home(false, color, shown));
    const over = frame(own, 1);
    assert.deepEqual(said(record(home(true), over, ...slide(own), over), theme).wrong, []);
    assert.deepEqual(
      said(record(home(true), over, ...slide(other), over), theme).wrong,
      [40, 60, 80],
      `a ${theme} app with a window of the other theme`
    );
  });
});

test('the launcher whose icons go before the app comes is not the app', () => {
  ['light', 'dark'].forEach((theme) => {
    const own = theme === 'light' ? LIGHT : DARK;
    const other = theme === 'light' ? DARK : LIGHT;
    const start = said(record(frame(), frame(other, 0.18), frame(own, 1)), theme);
    assert.deepEqual(start.wrong, []);
    assert.equal(start.mappedAfter, 40);
  });
});

test('an app that never comes, and one that never covers the launcher', () => {
  assert.deepEqual(said(record(frame(), frame(), frame()), 'light').frames, []);
  assert.equal(said(record(frame(), frame(LIGHT, 0.5), frame(LIGHT, 0.5)), 'light').covered, false);
});

// A screen of 30 by 100 pixels in `color`, `strip` columns of it in `other` from `x` on.
const screen = (color, { other = color, x = 0, strip = 0, from = 0 } = {}) => {
  const [width, height] = [30, 100];
  const rgb = Buffer.alloc(width * height * 3);
  for (let at = 0; at < width * height; at += 1) {
    const column = at % width;
    const inStrip = column >= x && column < x + strip && at >= from * width;
    rgb.set(inStrip ? other : color, at * 3);
  }
  return { width, height, rgb };
};
const shown = (...screens) => ({
  frames: screens.map((one, i) => ({ light: 1, dark: 1, ...one, t: i * 20 })),
});
/** A screen `comingRecording` found to be the launcher's. */
const home = { ...screen(DARK), light: 0, dark: 0 };

[
  { theme: 'light', own: LIGHT, other: DARK },
  { theme: 'dark', own: DARK, other: LIGHT },
].forEach(({ theme, own, other }) => {
  test(`a gap between two ${theme} windows that slide is found, however narrow`, () => {
    const recording = shown(screen(own), screen(own, { other, x: 28, strip: 1 }), screen(own));
    assert.deepEqual(
      gapFrames(recording, theme).map((f) => f.t),
      [20]
    );
  });

  test(`what is around a ${theme} window that is coming, or in it, is no gap`, () => {
    const recording = shown(
      screen(own, { other, x: 0, strip: 3 }),
      screen(own),
      screen(own, { other, x: 10, strip: 10, from: 60 })
    );
    assert.deepEqual(gapFrames(recording, theme), []);
  });

  test(`the launcher beside a ${theme} window that comes a second time is no gap`, () => {
    const beside = screen(own, { other, x: 27, strip: 3 });
    const recording = shown(screen(own), home, beside, screen(own), beside, screen(own));
    assert.deepEqual(
      gapFrames(recording, theme).map((f) => f.t),
      [80]
    );
  });
});
