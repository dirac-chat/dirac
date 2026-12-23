import assert from 'node:assert/strict';
import test from 'node:test';

import { inspectAnimatedImageFile } from './animatedImage';

const ascii = (text: string) => new TextEncoder().encode(text);

const u32be = (value: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
};

const u32le = (value: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};

const pngChunk = (type: string, data: Uint8Array) => [
  u32be(data.length),
  ascii(type),
  data,
  u32be(0),
];

const ihdr = (width: number, height: number) =>
  pngChunk('IHDR', new Uint8Array([...u32be(width), ...u32be(height), 8, 2, 0, 0, 0]));

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

// Image data large enough that reading it whole would show (> 128 KiB head read).
const IMAGE_BYTES = 512 * 1024;

/** A file that counts the bytes read from it, and refuses to be read whole. */
const countedFile = (parts: Uint8Array[]) => {
  const blob = new Blob(parts.map((part) => new Uint8Array(part)));
  const reads = { bytes: 0, whole: 0 };
  const wrap = (part: Blob, whole: boolean): Blob =>
    ({
      size: part.size,
      type: part.type,
      slice: (start?: number, end?: number) => wrap(part.slice(start, end), false),
      arrayBuffer: async () => {
        if (whole) reads.whole += 1;
        reads.bytes += part.size;
        return part.arrayBuffer();
      },
    } as unknown as Blob);
  return { file: wrap(blob, true), reads };
};

test('a large still PNG is known from its chunks before the image data', async () => {
  const { file, reads } = countedFile([
    PNG_SIGNATURE,
    ...ihdr(10000, 10000),
    ...pngChunk('tEXt', ascii('Comment\0invented')),
    u32be(IMAGE_BYTES),
    ascii('IDAT'),
    new Uint8Array(IMAGE_BYTES),
    u32be(0),
    ...pngChunk('IEND', new Uint8Array()),
  ]);
  const inspection = await inspectAnimatedImageFile(file);
  assert.equal(inspection.animated, false);
  assert.equal(inspection.mimeType, 'image/png');
  assert.equal(inspection.width, 10000);
  assert.equal(inspection.height, 10000);
  assert.equal(inspection.size, file.size);
  assert.equal(reads.whole, 0);
  assert.ok(reads.bytes < 128 * 1024, `read ${reads.bytes} bytes`);
});

test('a PNG with very many chunks before its image data is read at once', async () => {
  const file = new Blob(
    [
      PNG_SIGNATURE,
      ...ihdr(20, 10),
      ...Array.from({ length: 20_000 }, () => pngChunk('tEXt', new Uint8Array(0))).flat(),
      ...pngChunk('IDAT', new Uint8Array(16)),
      ...pngChunk('IEND', new Uint8Array(0)),
    ].map((part) => new Uint8Array(part))
  );
  let reads = 0;
  const { slice } = file;
  file.slice = (...range) => {
    reads += 1;
    return slice.apply(file, range);
  };
  const inspection = await inspectAnimatedImageFile(file);
  assert.deepEqual([inspection.width, inspection.height], [20, 10]);
  assert.ok(reads < 1000, `${reads} reads`);
});

test('an animated PNG is known from the animation control before its image data', async () => {
  const { file, reads } = countedFile([
    PNG_SIGNATURE,
    ...ihdr(640, 480),
    ...pngChunk('acTL', new Uint8Array([...u32be(12), ...u32be(0)])),
    u32be(IMAGE_BYTES),
    ascii('IDAT'),
    new Uint8Array(IMAGE_BYTES),
    u32be(0),
  ]);
  const inspection = await inspectAnimatedImageFile(file);
  assert.equal(inspection.animated, true);
  assert.equal(inspection.format, 'apng');
  assert.equal(inspection.frameCount, 12);
  assert.equal(inspection.size, file.size);
  assert.equal(reads.whole, 0);
});

test('a PNG with a large chunk before its image data is read whole', async () => {
  const { file, reads } = countedFile([
    PNG_SIGNATURE,
    ...ihdr(640, 480),
    ...pngChunk('iTXt', new Uint8Array(256 * 1024)),
    ...pngChunk('acTL', new Uint8Array([...u32be(3), ...u32be(0)])),
    ...pngChunk('IDAT', new Uint8Array(16)),
  ]);
  const inspection = await inspectAnimatedImageFile(file);
  assert.equal(inspection.animated, true);
  assert.equal(reads.whole, 1);
});

const webpChunk = (type: string, data: Uint8Array) => [ascii(type), u32le(data.length), data];

const vp8x = (flags: number) =>
  webpChunk('VP8X', new Uint8Array([flags, 0, 0, 0, 0x0f, 0x27, 0, 0x0f, 0x27, 0]));

test('a large still WebP is known from its extended header', async () => {
  const { file, reads } = countedFile([
    ascii('RIFF'),
    u32le(0),
    ascii('WEBP'),
    ...vp8x(0),
    ...webpChunk('VP8 ', new Uint8Array(IMAGE_BYTES)),
  ]);
  const inspection = await inspectAnimatedImageFile(file);
  assert.equal(inspection.animated, false);
  assert.equal(inspection.width, 10000);
  assert.equal(reads.whole, 0);
});

test('an animated WebP and a GIF are read whole to count their frames', async () => {
  const webp = countedFile([
    ascii('RIFF'),
    u32le(0),
    ascii('WEBP'),
    ...vp8x(0x02),
    ...webpChunk('ANIM', new Uint8Array(6)),
    ...webpChunk('ANMF', new Uint8Array(IMAGE_BYTES)),
    ...webpChunk('ANMF', new Uint8Array(16)),
  ]);
  const animated = await inspectAnimatedImageFile(webp.file);
  assert.equal(animated.animated, true);
  assert.equal(animated.frameCount, 2);
  assert.equal(webp.reads.whole, 1);

  const gif = countedFile([ascii('GIF89a'), new Uint8Array(IMAGE_BYTES)]);
  await inspectAnimatedImageFile(gif.file);
  assert.equal(gif.reads.whole, 1);
});

test('a large JPEG is not read whole', async () => {
  const { file, reads } = countedFile([
    new Uint8Array([0xff, 0xd8, 0xff]),
    new Uint8Array(IMAGE_BYTES),
  ]);
  const inspection = await inspectAnimatedImageFile(file);
  assert.equal(inspection.animated, false);
  assert.equal(inspection.size, file.size);
  assert.equal(reads.whole, 0);
});
