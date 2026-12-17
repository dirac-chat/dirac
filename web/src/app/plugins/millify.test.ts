import assert from 'node:assert/strict';
import test from 'node:test';
import { millify } from './millify';

test('millify formats counts identically to millify defaults', () => {
  const cases: Array<[number, string]> = [
    [0, '0'],
    [1, '1'],
    [99, '99'],
    [999, '999'],
    [1000, '1K'],
    [1049, '1K'],
    [1050, '1.1K'],
    [1250, '1.3K'],
    [9999, '10K'],
    [99999, '100K'],
    [999950, '1M'],
    [1000000, '1M'],
    [1500000, '1.5M'],
    [2345678, '2.3M'],
    [1e9, '1B'],
    [1.25e9, '1.3B'],
    [1e12, '1T'],
    [-1250, '-1.3K'],
    [1e15, '1P'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(millify(input), expected, String(input));
  }
});
