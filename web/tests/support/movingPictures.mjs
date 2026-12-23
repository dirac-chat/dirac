// Small moving pictures for the suites, whose frames are each of one color,
// so that a suite sees by a pixel which frame is shown.

import zlib from 'node:zlib';
import { drawnPicture } from './drawnPicture.mjs';

const u16 = (value) => [value & 255, (value >> 8) & 255];

/**
 * A GIF without compression: `padding` bytes of comment stand after the first
 * frame, which makes it as large as a check needs it. The colors come `times`
 * times over.
 */
export const movingGif = ({ width, height, colors, ms = 200, padding = 0, times = 1 }) => {
  const table = [...colors, ...Array(4 - colors.length).fill([0, 0, 0])].flat();
  const blocks = (bytes) => {
    const out = [];
    for (let at = 0; at < bytes.length; at += 255) {
      const part = bytes.subarray(at, at + 255);
      out.push(Buffer.from([part.length]), part);
    }
    return Buffer.concat([...out, Buffer.from([0])]);
  };
  const image = (index) => {
    // Codes of three bits: the table is emptied before a code would need four.
    const bits = [];
    const code = (value) => bits.push(value & 1, (value >> 1) & 1, (value >> 2) & 1);
    for (let at = 0; at < width * height; at += 1) {
      if (at % 2 === 0) code(4);
      code(index);
    }
    code(5);
    const bytes = Buffer.alloc(Math.ceil(bits.length / 8));
    bits.forEach((bit, at) => {
      bytes[at >> 3] |= bit << (at & 7);
    });
    return bytes;
  };
  const images = colors.map((_, index) => blocks(image(index)));
  const order = Array.from({ length: times }, () => [...images.keys()]).flat();
  const frames = order.flatMap((index, turn) => [
    Buffer.from([0x21, 0xf9, 4, 0, ...u16(ms / 10), 0, 0]),
    Buffer.from([0x2c, 0, 0, 0, 0, ...u16(width), ...u16(height), 0, 2]),
    images[index],
    ...(turn === 0 && padding
      ? [Buffer.from([0x21, 0xfe]), blocks(Buffer.alloc(padding, 0x61))]
      : []),
  ]);
  return Buffer.concat([
    Buffer.from('GIF89a'),
    Buffer.from([...u16(width), ...u16(height), 0xf1, 0, 0, ...table]),
    Buffer.from([0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0]),
    ...frames,
    Buffer.from([0x3b]),
  ]);
};

const pngChunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return chunk;
};
const pngChunks = (png) => {
  const chunks = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    chunks.push({
      type: png.toString('latin1', at + 4, at + 8),
      data: png.subarray(at + 8, at + 8 + length),
    });
    at += length + 12;
  }
  return chunks;
};

/** The same as a PNG that moves. */
export const movingPng = ({ width, height, colors, ms = 200 }) => {
  const pictures = colors.map((color) => pngChunks(drawnPicture(width, height, () => color)));
  let sequence = 0;
  const number = () => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(sequence, 0);
    sequence += 1;
    return bytes;
  };
  const frames = pictures.flatMap((chunks, index) => {
    const control = Buffer.alloc(22);
    control.writeUInt32BE(width, 0);
    control.writeUInt32BE(height, 4);
    control.writeUInt16BE(ms, 16);
    control.writeUInt16BE(1000, 18);
    const data = Buffer.concat(
      chunks.filter(({ type }) => type === 'IDAT').map((chunk) => chunk.data)
    );
    const before = pngChunk('fcTL', Buffer.concat([number(), control]));
    const picture =
      index === 0 ? pngChunk('IDAT', data) : pngChunk('fdAT', Buffer.concat([number(), data]));
    return [before, picture];
  });
  const count = Buffer.alloc(8);
  count.writeUInt32BE(colors.length, 0);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', pictures[0].find(({ type }) => type === 'IHDR').data),
    pngChunk('acTL', count),
    ...frames,
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

/** A WebP that is red for 400 ms and then blue for as long, over and over. */
export const MOVING_WEBP = Buffer.from(
  'UklGRtYAAABXRUJQVlA4WAoAAAACAAAALwAADwAAQU5JTQYAAAD/////AABBTk1GVAAAAAAAAAAAAC8AAA8AAJABAAJWUDggPAAAADADAJ0BKjAAEAA+tVCiTCckoyIqqADgFoljAMNigABVoQAA/u0HL+6L7UU7D/9cB/84D/5wH8tJYUIAAEFOTUZOAAAAAAAAAAAALwAADwAAkAEAAFZQOCA2AAAAlAIAnQEqMAAQAD61UKJMAqqAAAFoljAMoAHdBAAA/vGVj/9cB//zgP/+cB/Mt+DQJ/wm5QAA',
  'base64'
);
