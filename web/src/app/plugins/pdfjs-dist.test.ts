import assert from 'node:assert/strict';
import test from 'node:test';
import { pageSharpness } from './pdfjs-dist';

test('a page has the pixels of the screen, as long as it can be drawn', () => {
  assert.equal(pageSharpness(612, 792, 1), 1);
  assert.equal(pageSharpness(612, 792, 3), 3);
  // As large as a page can be, on a fine screen.
  const sharpness = pageSharpness(14_400, 14_400, 2);
  assert.ok(sharpness > 0.28 && (14_400 * sharpness) ** 2 <= 4096 ** 2 + 1, `${sharpness}`);
});

test('a long strip of a page is no longer than a canvas can be', () => {
  const sides = [
    [100, 14_400],
    [14_400, 100],
  ];
  sides.forEach(([width, height]) => {
    const sharpness = pageSharpness(width, height, 3);
    assert.equal(Math.round(Math.max(width, height) * sharpness), 16_384);
  });
});
