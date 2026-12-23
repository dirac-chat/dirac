import test from 'node:test';
import assert from 'node:assert/strict';
import { GB, MB, shownSize, sizeOptions } from './sizes';

test('sizes are short and never nothing where there is something', () => {
  assert.equal(shownSize(0), '0 MB');
  assert.equal(shownSize(10), 'less than 0.1 MB');
  assert.equal(shownSize(3.52 * MB), '3.5 MB');
  assert.equal(shownSize(480.4 * MB), '480 MB');
  assert.equal(shownSize(2 * GB), '2 GB');
  assert.equal(shownSize(1.26 * GB), '1.3 GB');
});

test('a size of one’s own is offered among the usual ones, in order', () => {
  const values = (now?: number) => sizeOptions([MB, GB], now).map(({ label }) => label);
  assert.deepEqual(values(), ['1 MB', '1 GB']);
  assert.deepEqual(values(GB), ['1 MB', '1 GB']);
  assert.deepEqual(values(300 * MB), ['1 MB', '300 MB', '1 GB']);
});
