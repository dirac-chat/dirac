import test from 'node:test';
import assert from 'node:assert/strict';
import { PictureLook, lookDistance, lookOf, looksAlike } from './pictureLook';

type Color = [red: number, green: number, blue: number, alpha: number];
/** What is at a place of a picture that reaches from 0 to 1 both ways. */
type Drawing = (x: number, y: number) => Color;

const CLEAR: Color = [0, 0, 0, 0];
const WHITE: Color = [255, 255, 255, 255];
const DARK: Color = [40, 30, 30, 255];

/** The drawing as pixels, each the mean of 16 places in it, as a browser makes a picture smaller. */
const pixels = (draw: Drawing, width: number, height = width) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const sum = [0, 0, 0, 0];
      for (let part = 0; part < 16; part += 1) {
        const x = (column + ((part % 4) + 0.5) / 4) / width;
        const y = (row + (Math.floor(part / 4) + 0.5) / 4) / height;
        const [red, green, blue, alpha] = draw(x, y);
        sum[0] += red * alpha;
        sum[1] += green * alpha;
        sum[2] += blue * alpha;
        sum[3] += alpha;
      }
      const at = (row * width + column) * 4;
      for (let part = 0; part < 3; part += 1) data[at + part] = sum[3] ? sum[part] / sum[3] : 0;
      data[at + 3] = sum[3] / 16;
    }
  }
  return { data, width, height };
};

const within = (x: number, y: number, middleX: number, middleY: number, radius: number) =>
  Math.hypot(x - middleX, y - middleY) < radius;

/** A round face of one set: its members differ in the mouth alone. */
const face =
  (mouth: 'open' | 'line', skin: Color = [250, 200, 60, 255]): Drawing =>
  (x, y) => {
    if (within(x, y, 0.35, 0.4, 0.07) || within(x, y, 0.65, 0.4, 0.07)) return DARK;
    if (mouth === 'open' && within(x, y, 0.5, 0.68, 0.14)) return DARK;
    if (mouth === 'line' && Math.abs(y - 0.68) < 0.03 && Math.abs(x - 0.5) < 0.18) return DARK;
    return within(x, y, 0.5, 0.5, 0.45) ? skin : CLEAR;
  };

const onBackground =
  (draw: Drawing, background: Color): Drawing =>
  (x, y) => {
    const color = draw(x, y);
    return color[3] ? color : background;
  };

/** With `border` of the background around it on each side. */
const bordered =
  (draw: Drawing, border: number, background: Color): Drawing =>
  (x, y) => {
    const [inX, inY] = [x, y].map((place) => (place - border) / (1 - 2 * border));
    return inX < 0 || inY < 0 || inX > 1 || inY > 1 ? background : draw(inX, inY);
  };

const look = (draw: Drawing, width = 48, height = width): PictureLook => {
  const found = lookOf(pixels(draw, width, height));
  assert.ok(found, 'the picture has a look');
  return found;
};
const alike = (a: PictureLook, b: PictureLook) => looksAlike(lookDistance(a, b));

const open = look(face('open'));

test('a picture looks like itself', () => {
  assert.equal(lookDistance(open, open), 0);
});

test('one picture is found in another size, on white and with a border', () => {
  assert.ok(alike(open, look(face('open'), 32)), 'smaller');
  assert.ok(alike(open, look(onBackground(face('open'), WHITE))), 'on white');
  assert.ok(alike(open, look(bordered(face('open'), 0.12, CLEAR))), 'with a clear border');
  const onWhite = onBackground(face('open'), WHITE);
  assert.ok(alike(open, look(bordered(onWhite, 0.12, WHITE))), 'with a white border');
});

test('faces that differ in the mouth alone are two pictures', () => {
  assert.ok(!alike(open, look(face('line'))));
});

test('one picture in other colors is another', () => {
  assert.ok(!alike(open, look(face('open', [90, 160, 250, 255]))));
});

test('how far two looks are apart is the same both ways', () => {
  const line = look(face('line'));
  assert.equal(lookDistance(open, line), lookDistance(line, open));
});

test('a picture that is not square has a look, and an empty one has none', () => {
  assert.ok(alike(look(face('open'), 48, 30), look(face('open'), 48, 30)));
  assert.equal(lookOf(pixels(() => CLEAR, 48)), undefined);
  assert.equal(lookOf(pixels(() => WHITE, 48)), undefined);
});
