/* eslint-disable no-bitwise */

// What the first bytes of a picture say about it while the rest is still on
// its way: whether it moves, and its first frame as a still picture of its own.

const u16 = (bytes: Uint8Array, at: number) => bytes[at] | (bytes[at + 1] << 8);
const u24 = (bytes: Uint8Array, at: number) => u16(bytes, at) | (bytes[at + 2] << 16);
const u32 = (bytes: Uint8Array, at: number) => (u24(bytes, at) | (bytes[at + 3] << 24)) >>> 0;
const u32be = (bytes: Uint8Array, at: number) =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
const word = (bytes: Uint8Array, at: number, length = 4) =>
  String.fromCharCode(...bytes.subarray(at, at + length));

const joined = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const all = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  parts.forEach((part) => {
    all.set(part, at);
    at += part.length;
  });
  return all;
};

export type PictureStart = {
  /** Whether it moves; undefined while the bytes do not say. */
  moves?: boolean;
  /** Its size, once it is there. */
  width?: number;
  height?: number;
  /** How many frames have begun, or are announced. */
  frames: number;
  /** Where the first frame of a moving picture ends, once all of it is there. */
  firstEnds?: number;
};

const gifStart = (bytes: Uint8Array): PictureStart => {
  const start: PictureStart = { frames: 0 };
  if (bytes.length < 13) return start;
  start.width = u16(bytes, 6);
  start.height = u16(bytes, 8);
  const colors = (packed: number) => (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  let at = 13 + colors(bytes[10]);
  // The end of a row of blocks, each with its length before it.
  const afterBlocks = (from: number): number | undefined => {
    let next = from;
    while (next < bytes.length) {
      if (bytes[next] === 0) return next + 1;
      next += 1 + bytes[next];
    }
    return undefined;
  };
  while (at < bytes.length) {
    const block = bytes[at];
    if (block === 0x21) {
      const next = afterBlocks(at + 2);
      if (next === undefined) return start;
      at = next;
    } else if (block === 0x2c) {
      start.frames += 1;
      if (start.frames > 1) start.moves = true;
      if (at + 10 > bytes.length) return start;
      const next = afterBlocks(at + 11 + colors(bytes[at + 9]));
      if (next === undefined) return start;
      if (start.frames === 1) start.firstEnds = next;
      at = next;
    } else {
      // The end, or what no reader goes past.
      start.moves = start.frames > 1;
      return start;
    }
  }
  return start;
};

/** A chunk of a PNG or a WebP that has begun, with where it ends. */
type Chunk = {
  /** Its name where that is one of those that say something. */
  type: string | undefined;
  from: number;
  data: number;
  ends: number;
  whole: boolean;
};
/** Is given the chunks in their order, until it answers true. */
type Visit = (chunk: Chunk) => boolean | void;

// A file can have very many chunks: their names are compared as numbers.
const NAMES = new Map(
  ['IHDR', 'acTL', 'fcTL', 'IDAT', 'VP8X', 'ANMF', 'VP8 ', 'VP8L'].map((name) => [
    u32be(new TextEncoder().encode(name), 0),
    name,
  ])
);

const eachPngChunk = (bytes: Uint8Array, visit: Visit) => {
  let at = 8;
  while (at + 8 <= bytes.length) {
    const ends = at + 12 + u32be(bytes, at);
    const type = NAMES.get(u32be(bytes, at + 4));
    if (visit({ type, from: at, data: at + 8, ends, whole: ends <= bytes.length })) return;
    at = ends;
  }
};

const pngStart = (bytes: Uint8Array): PictureStart => {
  const start: PictureStart = { frames: 1 };
  let picture = false;
  eachPngChunk(bytes, ({ type, from, data, whole }) => {
    if (type === 'IHDR' && whole) {
      start.width = u32be(bytes, data);
      start.height = u32be(bytes, data + 4);
    } else if (type === 'acTL' && whole && start.moves === undefined) {
      start.frames = u32be(bytes, data);
      start.moves = start.frames > 1;
    } else if (type === 'IDAT') {
      picture = true;
      // What says that it moves stands before the picture.
      start.moves ??= false;
    } else if (picture) {
      start.firstEnds = from;
      return true;
    }
    return start.moves === false;
  });
  return start;
};

const eachWebpChunk = (bytes: Uint8Array, visit: Visit) => {
  let at = 12;
  while (at + 8 <= bytes.length) {
    const length = u32(bytes, at + 4);
    const ends = at + 8 + length + (length % 2);
    const type = NAMES.get(u32be(bytes, at));
    if (visit({ type, from: at, data: at + 8, ends, whole: ends <= bytes.length })) return;
    at = ends;
  }
};

const webpStart = (bytes: Uint8Array): PictureStart => {
  const start: PictureStart = { frames: 0 };
  eachWebpChunk(bytes, ({ type, data, ends, whole }) => {
    if (type === 'VP8X' && whole) {
      start.moves = (bytes[data] & 2) !== 0;
      start.width = u24(bytes, data + 4) + 1;
      start.height = u24(bytes, data + 7) + 1;
    } else if (type === 'ANMF') {
      start.frames += 1;
      if (start.frames === 1 && whole) start.firstEnds = ends;
    } else if (type === 'VP8 ' || type === 'VP8L') start.moves = false;
    return start.moves === false;
  });
  return start;
};

type Kind = 'gif' | 'png' | 'webp';
const kindOf = (bytes: Uint8Array): Kind | undefined => {
  if (word(bytes, 0, 4) === 'GIF8') return 'gif';
  if (word(bytes, 0, 4) === '\x89PNG') return 'png';
  if (word(bytes, 0, 4) === 'RIFF' && word(bytes, 8, 4) === 'WEBP') return 'webp';
  return undefined;
};

/** As many bytes say what kind of picture it is. */
const KIND_BYTES = 12;

/**
 * What the bytes that are there say. `whole` tells that no more will come.
 * Of the kinds that can move only these three do in Dirac: any other picture
 * is taken as a still one.
 */
export const startOf = (bytes: Uint8Array, whole = false): PictureStart => {
  if (bytes.length < KIND_BYTES) return { frames: 0, moves: whole ? false : undefined };
  const read = { gif: gifStart, png: pngStart, webp: webpStart };
  const kind = kindOf(bytes);
  if (!kind) return { frames: 1, moves: false };
  const start = read[kind](bytes);
  // A file that says it moves and has one frame does not.
  if (whole) start.moves = start.moves === true && start.frames > 1;
  return start;
};

/**
 * The first frame of a moving picture as a file of its own, complete, with
 * the same size and colors, made of the bytes that are there: undefined until
 * all of that frame is. No reader has to make sense of half a file.
 */
export const firstFrameOf = (bytes: Uint8Array): Blob | undefined => {
  if (bytes.length < KIND_BYTES) return undefined;
  const kind = kindOf(bytes);
  if (kind === 'gif') {
    const { firstEnds } = gifStart(bytes);
    if (firstEnds === undefined) return undefined;
    return new Blob([joined([bytes.subarray(0, firstEnds), Uint8Array.of(0x3b)])], {
      type: 'image/gif',
    });
  }
  if (kind === 'png') {
    const { firstEnds } = pngStart(bytes);
    if (firstEnds === undefined) return undefined;
    const kept: Uint8Array[] = [];
    eachPngChunk(bytes, ({ type, from, ends }) => {
      if (from >= firstEnds) return true;
      if (type !== 'acTL' && type !== 'fcTL') kept.push(bytes.subarray(from, ends));
      return false;
    });
    const end = Uint8Array.of(0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82);
    return new Blob([joined([bytes.subarray(0, 8), ...kept, end])], { type: 'image/png' });
  }
  if (kind === 'webp') {
    const { firstEnds } = webpStart(bytes);
    if (firstEnds === undefined) return undefined;
    // An animation of this one frame, which keeps its place on the picture.
    const file = new Uint8Array(bytes.slice(0, firstEnds));
    new DataView(file.buffer).setUint32(4, firstEnds - 8, true);
    return new Blob([file], { type: 'image/webp' });
  }
  return undefined;
};

/** Until so much of a file is there, it is looked into again with everything that comes. */
const LOOK_BYTES = 256 * 1024;

/** What has arrived of a file, in one piece. */
export class Arrived {
  private room = new Uint8Array(64 * 1024);

  private looked = 0;

  length = 0;

  /**
   * Whether enough has come since this last said so to look into the file
   * again, which goes through all of it: of a large one, an eighth more.
   */
  worthLook(): boolean {
    if (this.length > LOOK_BYTES && this.length < this.looked * 1.125) return false;
    this.looked = this.length;
    return true;
  }

  add(part: Uint8Array) {
    const needed = this.length + part.length;
    if (needed > this.room.length) {
      const larger = new Uint8Array(Math.max(needed, this.room.length * 2));
      larger.set(this.bytes);
      this.room = larger;
    }
    this.room.set(part, this.length);
    this.length = needed;
  }

  get bytes(): Uint8Array<ArrayBuffer> {
    return this.room.subarray(0, this.length);
  }
}
