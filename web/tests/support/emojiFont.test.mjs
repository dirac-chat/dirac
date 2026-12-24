// The emoji font is half a megabyte, and a browser fetches it for any
// character it may hold: its `unicode-range` says which it does. One too few
// and that emoji is drawn by the system; one too many and the font is fetched
// for text it cannot draw.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fontCharacters } from './fontCharacters.mjs';

const web = new URL('../../', import.meta.url);

test('the range of the emoji font is what the font draws', () => {
  const css = readFileSync(new URL('src/index.css', web), 'utf8');
  const face = css.match(/@font-face\s*\{[^}]*font-family: 'Twemoji'[^}]*\}/)?.[0] ?? '';
  const file = face.match(/url\('\.\.\/(public\/font\/[^']+)'\)/)?.[1];
  assert.ok(file, 'the face names its file');
  const ranges = face.match(/unicode-range:([^;]+);/)?.[1];
  assert.ok(ranges, 'the face has a range');
  const said = ranges.split(',').flatMap((range) => {
    const [from, to = from] = range
      .trim()
      .replace(/^U\+/, '')
      .split('-')
      .map((code) => parseInt(code, 16));
    return Array.from({ length: to - from + 1 }, (_, index) => from + index);
  });
  const hex = (codes) => codes.map((code) => `U+${code.toString(16).toUpperCase()}`);
  const drawn = fontCharacters(readFileSync(new URL(file, web)));
  // As a check of the reader itself: a thumb, a digit of a keycap, and no
  // letter, nor a tick, which the font's map names and gives no glyph.
  assert.ok(drawn.includes(0x1f44d) && drawn.includes(0x31));
  assert.ok(!drawn.includes(0x41) && !drawn.includes(0x2713));
  assert.deepEqual(hex(said), hex(drawn));
});
