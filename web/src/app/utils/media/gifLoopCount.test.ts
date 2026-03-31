import assert from 'node:assert/strict';
import test from 'node:test';

import { extractGifLoopCount } from './gifLoopCount';

test('extracts loop count from NETSCAPE application blocks', () => {
  const loop = extractGifLoopCount([
    {
      application: {
        id: 'NETSCAPE2.0',
        blocks: new Uint8Array([1, 5, 0, 0]),
      },
    },
  ]);

  assert.equal(loop, 5);
});

test('returns undefined when no supported application block exists', () => {
  const loop = extractGifLoopCount([
    {
      application: {
        id: 'NONE',
        blocks: new Uint8Array([0]),
      },
    },
  ]);

  assert.equal(loop, undefined);
});
