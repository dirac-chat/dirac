import assert from 'node:assert/strict';
import test from 'node:test';
import Prism from 'prismjs';
import { colorLimit, colorsFile, colorsPart } from './colorLimit';

/** Code of ordinary lines, this long in all. */
const lines = (length: number) => 'some words\n'.repeat(length).slice(0, length);
const part = (language: string, code: string) => ({ language, code });
const most = colorLimit(part('html', ''));

test('code is colored up to the limit of its language, by any of its names', () => {
  ['html', 'HTML', 'markup'].forEach((language) => {
    assert.equal(colorsPart([part(language, lines(most))], 0), true);
    assert.equal(colorsPart([part(language, lines(most + 1))], 0), false);
  });
});

test('a very long line or an unknown language lowers the limit', () => {
  assert.ok(colorLimit(part('json', 'a'.repeat(301))) < colorLimit(part('json', lines(301))));
  assert.ok(colorLimit(part('no-such-language', '')) < most);
});

test('the code blocks of a message share its limit', () => {
  const parts = [0.75, 0.75, 0.25, 0.1].map((share) => part('html', lines(most * share)));
  assert.deepEqual(
    parts.map((_, index) => colorsPart(parts, index)),
    [true, false, true, false]
  );
});

test('a text opened by itself has a higher limit', () => {
  assert.equal(colorsFile('html', lines(most + 1)), true);
  assert.equal(colorsFile('html', lines(most * 10)), false);
});

test('nothing is colored but what is asked for', () => assert.equal(Prism.manual, true));
