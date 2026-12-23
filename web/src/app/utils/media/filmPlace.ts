/* eslint-disable no-await-in-loop */

// Finds where a film says it was taken: MP4, MOV and 3GP (ISO base media), and
// Matroska with WebM. A film is never read whole, only its index is: what comes
// back are the few places to write over. Pictures and sound are not among them,
// and nothing moves, so that every offset in the file stays true.

import type { Change } from '../../../backend/sharedCopy';
import { blankXmpLocation, crc32 } from './compression/stripMetadata';

/** The largest index read: that of a film of many hours is far smaller. */
const MAX_INDEX = 64 * 1024 * 1024;
/** A film in more pieces than this is not looked through. */
const MAX_PARTS = 50_000;

const LOCATION_NAME = /location|gps|latitude|longitude/i;

const latin1 = new TextDecoder('latin1');
const textAt = (bytes: Uint8Array, start: number, end: number) =>
  latin1.decode(bytes.subarray(start, end));

const read = async (film: Blob, start: number, length: number): Promise<Uint8Array> =>
  new Uint8Array(await film.slice(start, start + length).arrayBuffer());

const uintAt = (bytes: Uint8Array, start: number, size: number): number => {
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + (bytes[start + i] ?? 0);
  return value;
};

/** What differs between two states of the same bytes, found at `offset` of the file. */
const differences = (before: Uint8Array, after: Uint8Array, offset: number): Change[] => {
  const changes: Change[] = [];
  let at = 0;
  while (at < before.length) {
    if (before[at] === after[at]) {
      at += 1;
    } else {
      const start = at;
      // Runs a few bytes apart are one.
      let last = at;
      while (at < before.length && at - last < 16) {
        if (before[at] !== after[at]) last = at;
        at += 1;
      }
      const bytes = after.slice(start, last + 1);
      const zeros = bytes.every((byte) => byte === 0);
      changes.push({
        start: offset + start,
        length: bytes.length,
        ...(zeros ? {} : { bytes }),
      });
    }
  }
  return changes;
};

// --- ISO base media: MP4, MOV, 3GP ---

type Box = { type: string; start: number; data: number; end: number };

const boxAt = (bytes: Uint8Array, start: number, limit: number): Box | undefined => {
  if (start + 8 > limit) return undefined;
  let size = uintAt(bytes, start, 4);
  let data = start + 8;
  if (size === 1) {
    size = uintAt(bytes, start + 8, 8);
    data += 8;
  }
  const end = start + size;
  if (end < data || end > limit) return undefined;
  return { type: textAt(bytes, start + 4, start + 8), start, data, end };
};

const boxesIn = (bytes: Uint8Array, start: number, end: number): Box[] => {
  const boxes: Box[] = [];
  let box = boxAt(bytes, start, end);
  while (box) {
    boxes.push(box);
    box = boxAt(bytes, box.end, end);
  }
  return boxes;
};

/** Makes a box one of free space, which every reader skips. */
const freeBox = (bytes: Uint8Array, box: Box) => {
  bytes.set([0x66, 0x72, 0x65, 0x65], box.start + 4); // free
  bytes.fill(0, box.data, box.end);
};

const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';
const isXmpBox = (bytes: Uint8Array, box: Box): boolean =>
  box.type === 'XMP_' ||
  (box.type === 'uuid' &&
    Array.from(bytes.subarray(box.data, box.data + 16), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('') === XMP_UUID);

/** The values a `meta` box holds under names of its own (`keys`), or iTunes'. */
const cleanMeta = (bytes: Uint8Array, meta: Box) => {
  // QuickTime's has no version and flags before its boxes, ISO's has.
  const plain = textAt(bytes, meta.data + 4, meta.data + 8) === 'hdlr';
  const boxes = boxesIn(bytes, meta.data + (plain ? 0 : 4), meta.end);
  const named = new Set<number>();
  boxes
    .filter(({ type }) => type === 'keys')
    .forEach((keys) => {
      // Each is a size, a namespace and a name; values name them from 1 on.
      boxesIn(bytes, keys.data + 8, keys.end).forEach((key, index) => {
        if (LOCATION_NAME.test(textAt(bytes, key.data, key.end))) named.add(index + 1);
      });
    });
  boxes
    .filter(({ type }) => type === 'ilst')
    .forEach((list) => {
      boxesIn(bytes, list.data, list.end).forEach((item) => {
        const own =
          item.type === '----' &&
          boxesIn(bytes, item.data, item.end).some(
            ({ type, data, end }) => type === 'name' && LOCATION_NAME.test(textAt(bytes, data, end))
          );
        if (own || item.type === '\xa9xyz' || named.has(uintAt(bytes, item.start + 4, 4))) {
          freeBox(bytes, item);
        }
      });
    });
};

// What cameras record beside picture and sound, in tracks of their own: GoPro
// (gpmd), DJI (djmd, dbgi), Sony (rtmd) and Android's camera motion (camm).
const SENSOR_TRACKS = new Set(['gpmd', 'djmd', 'dbgi', 'rtmd', 'camm']);

type Pieces = { start: number; length: number }[];

/** Where the samples of a track are, or undefined when its tables do not say. */
const samplesOf = (bytes: Uint8Array, table: Box[]): Pieces | undefined => {
  const find = (type: string) => table.find((box) => box.type === type);
  const [sizes, runs, chunks, longChunks] = ['stsz', 'stsc', 'stco', 'co64'].map(find);
  const offsets = chunks ?? longChunks;
  if (!sizes || !runs || !offsets) return undefined;
  const width = chunks ? 4 : 8;
  const chunkCount = uintAt(bytes, offsets.data + 4, 4);
  const sameSize = uintAt(bytes, sizes.data + 4, 4);
  const sampleCount = uintAt(bytes, sizes.data + 8, 4);
  const runCount = uintAt(bytes, runs.data + 4, 4);
  if (
    chunkCount > MAX_PARTS ||
    offsets.data + 8 + chunkCount * width > offsets.end ||
    runs.data + 8 + runCount * 12 > runs.end ||
    (!sameSize && sizes.data + 12 + sampleCount * 4 > sizes.end)
  ) {
    return undefined;
  }
  const pieces: Pieces = [];
  let sample = 0;
  let run = -1;
  for (let chunk = 0; chunk < chunkCount; chunk += 1) {
    while (run + 1 < runCount && uintAt(bytes, runs.data + 8 + (run + 1) * 12, 4) <= chunk + 1) {
      run += 1;
    }
    const perChunk = run < 0 ? 0 : uintAt(bytes, runs.data + 8 + run * 12 + 4, 4);
    const count = Math.min(perChunk, sampleCount - sample);
    let length = sameSize * count;
    if (!sameSize) {
      for (let i = 0; i < count; i += 1) {
        length += uintAt(bytes, sizes.data + 12 + (sample + i) * 4, 4);
      }
    }
    sample += count;
    if (length) {
      pieces.push({ start: uintAt(bytes, offsets.data + 8 + chunk * width, width), length });
    }
  }
  return pieces;
};

/**
 * Where the samples of a track that records the place are, once its entry in
 * the index is free space; undefined for any other track.
 */
const cleanTrack = async (
  film: Blob,
  bytes: Uint8Array,
  track: Box
): Promise<Pieces | undefined> => {
  const child = (parent: Box | undefined, type: string) =>
    parent && boxesIn(bytes, parent.data, parent.end).find((box) => box.type === type);
  const table = child(child(child(track, 'mdia'), 'minf'), 'stbl');
  const about = child(table, 'stsd');
  if (!table || !about) return undefined;
  const format = textAt(bytes, about.data + 12, about.data + 16);
  const timedPlace = format === 'mebx' && LOCATION_NAME.test(textAt(bytes, about.data, about.end));
  const text = format === 'tx3g' || format === 'text';
  if (!SENSOR_TRACKS.has(format) && !timedPlace && !text) return undefined;

  const pieces = samplesOf(bytes, boxesIn(bytes, table.data, table.end));
  if (!pieces?.every(({ start, length }) => start + length <= film.size)) return undefined;
  if (text) {
    // Subtitles are the sender's own, but drones write their position as such.
    const first = pieces[0] && (await read(film, pieces[0].start, Math.min(pieces[0].length, 512)));
    if (!first || !/\bgps\b|latitude/i.test(textAt(first, 0, first.length))) return undefined;
  }
  freeBox(bytes, track);
  return pieces;
};

const cleanBoxes = (bytes: Uint8Array, start: number, end: number) => {
  boxesIn(bytes, start, end).forEach((box) => {
    if (['moov', 'trak', 'udta'].includes(box.type)) cleanBoxes(bytes, box.data, box.end);
    else if (box.type === 'meta') cleanMeta(bytes, box);
    else if (box.type === '\xa9xyz' || box.type === 'loci') freeBox(bytes, box);
    else if (isXmpBox(bytes, box)) blankXmpLocation(bytes.subarray(box.data, box.end));
  });
};

const placeInMp4 = async (film: Blob): Promise<Change[]> => {
  const changes: Change[] = [];
  let start = 0;
  for (let part = 0; part < MAX_PARTS && start + 8 <= film.size; part += 1) {
    const head = await read(film, start, 16);
    let size = uintAt(head, 0, 4);
    if (size === 1) size = uintAt(head, 8, 8);
    else if (size === 0) size = film.size - start;
    const type = textAt(head, 4, 8);
    // In a film of fragments what is said of the whole comes before the first.
    if (size < 8 || start + size > film.size || type === 'moof') break;
    if (['moov', 'udta', 'meta', 'uuid'].includes(type) && size <= MAX_INDEX) {
      const before = await read(film, start, size);
      const after = before.slice();
      const [moov] = boxesIn(after, 0, size);
      if (type === 'moov' && moov) {
        const tracks = boxesIn(after, moov.data, moov.end).filter((box) => box.type === 'trak');
        for (let i = 0; i < tracks.length; i += 1) {
          changes.push(...((await cleanTrack(film, after, tracks[i])) ?? []));
        }
      }
      cleanBoxes(after, 0, size);
      changes.push(...differences(before, after, start));
    }
    start += size;
  }
  return changes;
};

// --- Matroska and WebM ---

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const TAGS = 0x1254c367;
const TAG = 0x7373;
const SIMPLE_TAG = 0x67c8;
const TAG_NAME = 0x45a3;
const CRC = 0xbf;
const VOID = 0xec;

type Element = { id: number; start: number; data: number; end: number };

/** The element at `start`; undefined for a damaged one and one of unknown size. */
const elementAt = (bytes: Uint8Array, start: number): Element | undefined => {
  const width = (at: number) => Math.clz32(bytes[at] ?? 0) - 23;
  const idWidth = width(start);
  const sizeWidth = width(start + idWidth);
  if (idWidth > 4 || sizeWidth > 8) return undefined;
  const data = start + idWidth + sizeWidth;
  if (data > bytes.length) return undefined;
  // The first byte without its marker bit: with it, eight bytes are too many.
  const first = bytes[start + idWidth] % 2 ** (8 - sizeWidth);
  const size = first * 256 ** (sizeWidth - 1) + uintAt(bytes, start + idWidth + 1, sizeWidth - 1);
  if (size === 2 ** (7 * sizeWidth) - 1) return undefined;
  return { id: uintAt(bytes, start, idWidth), start, data, end: data + size };
};

const elementsIn = (bytes: Uint8Array, start: number, end: number): Element[] => {
  const elements: Element[] = [];
  let element = start < end ? elementAt(bytes, start) : undefined;
  while (element && element.end <= end) {
    elements.push(element);
    element = element.end < end ? elementAt(bytes, element.end) : undefined;
  }
  return elements;
};

/** Makes an element one of the kind every reader skips, as long as it was. */
const voidElement = (bytes: Uint8Array, { start, data, end }: Element) => {
  const width = Math.min(data - start - 1, 8);
  // Its size, with the bit before it that says how wide it is.
  let size = end - start - 1 - width;
  const head: number[] = [];
  for (let i = 0; i < width; i += 1) {
    head.unshift(size % 256);
    size = Math.floor(size / 256);
  }
  head[0] += 2 ** (8 - width);
  bytes.fill(0, start, end);
  bytes.set([VOID, ...head], start);
};

/** Whether anything in it was taken out; a checksum before it is made anew. */
const cleanTags = (bytes: Uint8Array, start: number, end: number): boolean => {
  const elements = elementsIn(bytes, start, end);
  let changed = false;
  elements.forEach((element) => {
    if (element.id === SIMPLE_TAG) {
      const name = elementsIn(bytes, element.data, element.end).find(({ id }) => id === TAG_NAME);
      if (name && LOCATION_NAME.test(textAt(bytes, name.data, name.end))) {
        voidElement(bytes, element);
        changed = true;
        return;
      }
    }
    if (element.id === SIMPLE_TAG || element.id === TAG) {
      if (cleanTags(bytes, element.data, element.end)) changed = true;
    }
  });
  const [first] = elements;
  if (changed && first?.id === CRC && first.end - first.data === 4) {
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(
      first.data,
      crc32(bytes.subarray(first.end, end)),
      true
    );
  }
  return changed;
};

const placeInMatroska = async (film: Blob): Promise<Change[]> => {
  const changes: Change[] = [];
  let start = 0;
  for (let part = 0; part < MAX_PARTS && start < film.size; part += 1) {
    const element = elementAt(await read(film, start, 12), 0);
    // A segment may be of unknown size; what is in it is looked at in any case.
    if (!element && part !== 1) break;
    if (element?.id === SEGMENT || !element) {
      const head = await read(film, start, 12);
      if (uintAt(head, 0, 4) !== SEGMENT) break;
      start += 4 + Math.clz32(head[4]) - 23;
    } else {
      if (start + element.end > film.size) break;
      if (element.id === TAGS && element.end <= MAX_INDEX) {
        const before = await read(film, start, element.end);
        const after = before.slice();
        cleanTags(after, element.data, element.end);
        changes.push(...differences(before, after, start));
      }
      start += element.end;
    }
  }
  return changes;
};

/** Of a file's first bytes: whether it is a film of a kind looked through here. */
export const filmFormat = (head: Uint8Array): 'mp4' | 'matroska' | undefined => {
  if (uintAt(head, 0, 4) === EBML) return 'matroska';
  const type = head.length >= 12 ? textAt(head, 4, 8) : '';
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(type) ? 'mp4' : undefined;
};

/**
 * What to write over a film so that it no longer says where it was taken, in
 * order; nothing for one that does not say it, or cannot be read.
 */
export const placeInFilm = async (film: Blob, format: 'mp4' | 'matroska'): Promise<Change[]> => {
  const changes = await (format === 'mp4' ? placeInMp4(film) : placeInMatroska(film));
  return changes.sort((a, b) => a.start - b.start);
};
