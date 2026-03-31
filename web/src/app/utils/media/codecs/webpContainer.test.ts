import assert from 'node:assert/strict';
import test from 'node:test';

import { getAnimatedWebpLoopCount, setAnimatedWebpLoopCount } from './webpContainer';

const uint32ToBytesLE = (value: number): number[] => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return Array.from(bytes);
};

const createChunk = (fourCc: string, data: number[]): number[] => {
  const chunk = [
    ...fourCc.split('').map((char) => char.charCodeAt(0)),
    ...uint32ToBytesLE(data.length),
    ...data,
  ];
  if (data.length % 2 === 1) {
    chunk.push(0);
  }
  return chunk;
};

const createAnimatedWebpBytes = (): Uint8Array => {
  const chunks = [
    ...createChunk('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    ...createChunk('ANIM', [0, 0, 0, 0, 0, 0]),
  ];
  const riffSize = 4 + chunks.length;

  return new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    ...uint32ToBytesLE(riffSize),
    0x57,
    0x45,
    0x42,
    0x50,
    ...chunks,
  ]);
};

test('sets the loop count in the ANIM chunk', () => {
  const bytes = createAnimatedWebpBytes();
  const updated = setAnimatedWebpLoopCount(bytes, 3);
  const view = new DataView(updated.buffer, updated.byteOffset, updated.byteLength);

  assert.equal(view.getUint16(42, true), 3);
});

test('reads the loop count from the ANIM chunk', () => {
  const bytes = createAnimatedWebpBytes();
  const updated = setAnimatedWebpLoopCount(bytes, 7);

  assert.equal(getAnimatedWebpLoopCount(updated), 7);
});

test('leaves bytes unchanged when the ANIM chunk is missing', () => {
  const bytes = new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    0x10,
    0x00,
    0x00,
    0x00,
    0x57,
    0x45,
    0x42,
    0x50,
    ...createChunk('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  ]);

  assert.equal(setAnimatedWebpLoopCount(bytes, 2), bytes);
  assert.equal(getAnimatedWebpLoopCount(bytes), undefined);
});
