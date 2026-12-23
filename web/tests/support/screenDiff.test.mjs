import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePng, encodePng } from './png.mjs';
import { comparePictures, compareShots } from './screenDiff.mjs';
import { STYLES } from './screenShots.mjs';

const WIDTH = 160;
const HEIGHT = 80;
const PLAIN = {
  color: 'rgb(0, 0, 0)',
  'background-color': 'rgba(0, 0, 0, 0)',
  'background-image': 'none',
  'box-shadow': 'none',
  'outline-style': 'none',
  'outline-width': '0px',
  opacity: '1',
  filter: 'none',
  cursor: 'auto',
  'font-weight': '400',
};

const element = ({ style = {}, ...given }) => ({
  parent: -1,
  seen: true,
  tag: 'div',
  id: '',
  text: '',
  box: [0, 0, 10, 10],
  lines: [],
  role: '',
  name: '',
  description: '',
  states: '',
  ...given,
  styles: STYLES.map((name) => {
    const value = { ...PLAIN, ...style }[name];
    return value ?? (name.endsWith('-width') ? '0px' : '');
  }),
});
const button = (given = {}) =>
  element({
    tag: 'button',
    role: 'button',
    name: 'Send',
    box: [10, 10, 40, 20],
    ...given,
    style: { 'background-color': 'rgb(10, 20, 30)', cursor: 'pointer', ...given.style },
  });
const text = (words, box, given = {}) =>
  element({ tag: 'text', text: words, box, lines: [box], ...given });

const blank = encodePng(WIDTH, HEIGHT, () => [255, 255, 255]);
const shot = (elements, picture = blank) => ({ elements, picture });
const words = (before, after) =>
  compareShots(shot(before), shot(after)).map((difference) => difference.words);

/** Strokes like those of letters, `edge` dark at their sides. */
const strokes =
  (left, top, edge = 128, dark = 0) =>
  (x, y) => {
    const [column, row] = [x - left, y - top];
    if (column < 0 || row < 0 || column >= 60 || row >= 12) return [255, 255, 255];
    const shade = [255 - edge, dark, edge, 255, 255, 255][column % 6];
    return [shade, shade, shade];
  };

test('a PNG reads as it was written', () => {
  const colorAt = (x, y) => [x, y * 3, (x * y) % 256];
  const { width, height, channels, data } = decodePng(encodePng(WIDTH, HEIGHT, colorAt));
  assert.deepEqual([width, height, channels], [WIDTH, HEIGHT, 3]);
  const at = (31 * WIDTH + 77) * 3;
  assert.deepEqual([...data.subarray(at, at + 3)], colorAt(77, 31));
});

test('the same shot has no difference', () => {
  assert.deepEqual(words([button()], [button()]), []);
});

test('a pixel to the right is told, less than half of one is not', () => {
  assert.deepEqual(words([button()], [button({ box: [11, 10, 40, 20] })]), [
    'button “Send”: moved 1 px to the right',
  ]);
  assert.deepEqual(words([button()], [button({ box: [10.4, 10, 40, 20] })]), []);
});

test('rows that push one another on are told once, with how far', () => {
  const rows = (height) =>
    ['One', 'Two', 'Three'].map((name, index) =>
      button({ name, box: [0, index * height, 50, height] })
    );
  assert.deepEqual(words(rows(20), rows(21)), [
    'button “One”: 1 px taller',
    'button “Two” and 1 more element: moved 1 to 2 px down, 1 px taller',
  ]);
});

test('what moves together is told once', () => {
  const list = (by) =>
    ['One', 'Two', 'Three'].map((name, index) =>
      button({ name, box: [0, index * 20 + by, 50, 20] })
    );
  assert.deepEqual(words(list(0), list(1)), ['button “One” and 2 more elements: moved 1 px down']);
});

test('one step of a color, a weight and a cursor are told', () => {
  const after = button({ style: { 'background-color': 'rgb(11, 20, 30)', cursor: 'auto' } });
  assert.deepEqual(words([button()], [after]), [
    'button “Send”: background-color: rgb(10, 20, 30) → rgb(11, 20, 30)',
    'button “Send”: cursor: pointer → auto',
  ]);
  const box = [0, 0, 20, 12];
  const heavier = text('Hi', box, { style: { 'font-weight': '500' } });
  assert.deepEqual(words([text('Hi', box)], [heavier]), ['text “Hi”: font-weight: 400 → 500']);
  // Of what is around it an element has the opacity too.
  const faded = [element({ style: { opacity: '0.5' } }), button({ parent: 0 })];
  assert.deepEqual(words([element({}), button({ parent: 0 })], faded), [
    'button “Send”: opacity: none → 0.50',
  ]);
});

test('another name, role or state is told, and the text of a control once', () => {
  assert.deepEqual(words([button()], [button({ name: 'Send now' })]), [
    'button “Send”: name: “Send” → “Send now”',
  ]);
  assert.deepEqual(words([button()], [button({ states: 'disabled: true' })]), [
    'button “Send”: states: nothing → “disabled: true”',
  ]);
  const labeled = (name) => [button({ name }), text(name, [12, 12, 30, 12], { parent: 0 })];
  assert.equal(words(labeled('Send'), labeled('Go')).length, 1);
});

test('an element more or less is told, a wrapper is not', () => {
  assert.deepEqual(words([button()], [button(), button({ name: 'Cancel' })]), [
    'button “Cancel”: is new',
  ]);
  assert.deepEqual(words([button(), text('Hi', [0, 0, 9, 9])], [button()]), ['text “Hi”: is gone']);
  assert.deepEqual(words([button()], [element({}), button({ parent: 0 })]), []);
});

test('a state that is not reached any more is told', () => {
  const [difference] = compareShots(shot([button()]), { failed: 'no such button' });
  assert.equal(difference.words, 'cannot be reached any more: no such button');
});

test('letters with other edges are the same, others are not', () => {
  const box = [[20, 20, 60, 12]];
  const before = encodePng(WIDTH, HEIGHT, strokes(20, 20));
  const differs = (colorAt) => comparePictures(before, encodePng(WIDTH, HEIGHT, colorAt), box);
  assert.deepEqual(differs(strokes(20, 20, 140, 10)), []);
  assert.equal(differs(strokes(21, 20)).length, 1);
  assert.equal(differs(strokes(20, 21)).length, 1);
  assert.equal(differs(() => [255, 255, 255]).length, 1);
  // Outside a text the same edges count.
  const drawn = encodePng(WIDTH, HEIGHT, strokes(20, 20, 140, 10));
  assert.equal(comparePictures(before, drawn, []).length, 1);
});

test('what only the picture shows is told with the element it is at', () => {
  const picture = encodePng(WIDTH, HEIGHT, (x, y) =>
    x > 20 && x < 40 && y > 12 && y < 28 ? [254, 255, 255] : [255, 255, 255]
  );
  const [difference, ...more] = compareShots(shot([button()]), shot([button()], picture));
  assert.equal(more.length, 0);
  assert.equal(difference.kind, 'drawn');
  assert.match(difference.words, /^is drawn differently at button “Send”/);
});

test('a few faint pixels at a corner are not told', () => {
  const corner = encodePng(WIDTH, HEIGHT, (x, y) =>
    x < 3 && y < 3 ? [252, 252, 252] : [255, 255, 255]
  );
  assert.deepEqual(comparePictures(blank, corner), []);
});
