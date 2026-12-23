// Reads the pictures the browser takes, and writes the ones the mock world
// serves: PNG with eight bits a channel, not interlaced.

import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 2: 3, 6: 4 };

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return out;
};

/** A PNG whose pixels `colorAt(x, y)` gives as `[red, green, blue]`. */
export const encodePng = (width, height, colorAt) => {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  let at = 0;
  for (let y = 0; y < height; y += 1) {
    at += 1;
    for (let x = 0; x < width; x += 1) {
      const color = colorAt(x, y);
      rows[at] = color[0];
      rows[at + 1] = color[1];
      rows[at + 2] = color[2];
      at += 3;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/** What a row's bytes add up to, by the filter it was written with. */
const unfilter = (filter, row, above, step) => {
  /* eslint-disable no-param-reassign */
  const { length } = row;
  if (filter === 1) {
    for (let at = step; at < length; at += 1) row[at] += row[at - step];
  } else if (filter === 2) {
    for (let at = 0; at < length; at += 1) row[at] += above[at];
  } else if (filter === 3) {
    for (let at = 0; at < length; at += 1) {
      const left = at < step ? 0 : row[at - step];
      row[at] += (left + above[at]) >> 1;
    }
  } else if (filter === 4) {
    for (let at = 0; at < length; at += 1) {
      const left = at < step ? 0 : row[at - step];
      const up = above[at];
      const corner = at < step ? 0 : above[at - step];
      const guess = left + up - corner;
      const [toLeft, toUp, toCorner] = [
        Math.abs(guess - left),
        Math.abs(guess - up),
        Math.abs(guess - corner),
      ];
      if (toLeft <= toUp && toLeft <= toCorner) row[at] += left;
      else row[at] += toUp <= toCorner ? up : corner;
    }
  }
  /* eslint-enable no-param-reassign */
};

/** The pixels of a PNG: `{ width, height, channels, data }`, row after row. */
export const decodePng = (file) => {
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new Error('This is not a PNG');
  const packed = [];
  let width = 0;
  let height = 0;
  let channels = 0;
  for (let at = 8; at < file.length; ) {
    const length = file.readUInt32BE(at);
    const type = file.toString('latin1', at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = CHANNELS[body[9]];
      if (body[8] !== 8 || !channels || body[12] !== 0) {
        throw new Error('This kind of PNG is not read here');
      }
    } else if (type === 'IDAT') packed.push(body);
    at += length + 12;
  }
  const rows = zlib.inflateSync(Buffer.concat(packed));
  const stride = width * channels;
  const data = new Uint8Array(stride * height);
  let above = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const row = data.subarray(y * stride, (y + 1) * stride);
    row.set(rows.subarray(start + 1, start + 1 + stride));
    unfilter(rows[start], row, above, channels);
    above = row;
  }
  return { width, height, channels, data };
};
