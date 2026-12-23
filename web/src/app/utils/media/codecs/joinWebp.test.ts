/* eslint-disable no-bitwise */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectAnimatedImageBytes } from '../animatedImage';
import { joinWebp } from './joinWebp';
import { getAnimatedWebpLoopCount } from './webpContainer';

const le = (value: number, length: number) =>
  Array.from({ length }, (_, index) => (value >>> (8 * index)) & 255);
const chunk = (type: string, data: number[]) => [
  ...Buffer.from(type),
  ...le(data.length, 4),
  ...data,
  ...(data.length % 2 ? [0] : []),
];
const file = (...chunks: number[][]) =>
  Uint8Array.from([
    ...Buffer.from('RIFF'),
    ...le(4 + chunks.flat().length, 4),
    ...Buffer.from('WEBP'),
    ...chunks.flat(),
  ]);
const frame = (width: number, height: number, ms: number, left = 0) =>
  chunk('ANMF', [
    ...le(left / 2, 3),
    ...le(0, 3),
    ...le(width - 1, 3),
    ...le(height - 1, 3),
    ...le(ms, 3),
    0,
    ...chunk('VP8 ', [ms]),
  ]);
const extended = (alpha: boolean) => chunk('VP8X', [2 | (alpha ? 16 : 0), ...Array(9).fill(0)]);
const animation = (alpha: boolean, ...frames: number[][]) =>
  file(extended(alpha), chunk('ANIM', [0, 0, 0, 0, 0, 0]), ...frames);

/** Of each frame how wide it is, how long it shows, and whether it replaces what was there. */
const framesIn = (bytes: Uint8Array) => {
  const found: [number, number, boolean][] = [];
  let at = 12;
  while (at < bytes.length) {
    const view = Buffer.from(bytes.buffer, bytes.byteOffset + at);
    if (view.toString('latin1', 0, 4) === 'ANMF') {
      found.push([view.readUIntLE(14, 3) + 1, view.readUIntLE(20, 3), (view[23] & 2) !== 0]);
    }
    const length = view.readUInt32LE(4);
    at += 8 + length + (length % 2);
  }
  return found;
};

test('parts become one animation with the times of the source', () => {
  const joined = joinWebp(
    [
      // The encoder guessed the last of each.
      { bytes: animation(false, frame(12, 4, 40), frame(6, 4, 7, 2)), durations: [40, 50] },
      { bytes: animation(true, frame(12, 4, 60), frame(12, 4, 9)), durations: [60, 70] },
    ],
    12,
    4,
    3
  );
  assert.deepEqual(framesIn(joined), [
    [12, 40, true],
    [6, 50, false],
    [12, 60, true],
    [12, 70, false],
  ]);
  const { animated, width, height, frameCount } = inspectAnimatedImageBytes(joined);
  assert.deepEqual([animated, width, height, frameCount], [true, 12, 4, 4]);
  assert.equal(getAnimatedWebpLoopCount(joined), 3);
  assert.equal(Buffer.from(joined).readUInt32LE(4), joined.length - 8);
  assert.equal(joined[20] & 16, 16, 'one part has holes');
});

test('frames that are the same are shown as long as all of them', () => {
  const joined = joinWebp(
    [
      // All the same: a still picture came back.
      { bytes: file(chunk('VP8 ', [1, 2, 3])), durations: [100, 100, 30] },
      { bytes: animation(false, frame(12, 4, 80), frame(12, 4, 5)), durations: [40, 40, 90] },
    ],
    12,
    4,
    0
  );
  assert.deepEqual(framesIn(joined), [
    [12, 230, true],
    [12, 80, true],
    [12, 90, false],
  ]);
});

test('a part that does not begin with a whole picture is refused', () => {
  const small = { bytes: animation(false, frame(6, 4, 40), frame(12, 4, 40)), durations: [1, 1] };
  assert.throws(() => joinWebp([small], 12, 4, 0));
  assert.throws(() => joinWebp([{ bytes: file(), durations: [1] }], 12, 4, 0));
});
