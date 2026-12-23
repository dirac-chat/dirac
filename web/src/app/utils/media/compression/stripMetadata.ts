/* eslint-disable no-bitwise, no-continue, no-use-before-define */

// Unconditional, lossless geo-data stripping. Removes the GPS IFD, embedded
// EXIF thumbnail (which can itself carry geo), and the places XMP and IPTC name
// from JPEG / PNG / GIF / WebP / HEIC / AVIF / TIFF containers WITHOUT
// re-encoding pixels. Camera/lens/exposure EXIF and PNG text chunks (character
// cards / AI-gen payloads) are preserved. Films are in ../filmPlace.ts.
//
// See docs/media.md, "Metadata policy".

import { readPngKeyword } from './pngChunks';

const ascii = new TextDecoder('ascii');
const readAscii = (b: Uint8Array, s: number, n: number) => ascii.decode(b.subarray(s, s + n));

// ---------------------------------------------------------------------------
// TIFF (EXIF payload) rebuilder — drops GPSInfo + IFD1 (thumbnail), keeps the
// rest. Output keeps the source byte order so value bytes copy verbatim.
// ---------------------------------------------------------------------------

const TIFF_TYPE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};

const GPS_INFO_TAG = 0x8825;
const EXIF_IFD_TAG = 0x8769;
const INTEROP_IFD_TAG = 0xa005;
const XMP_TAG = 0x02bc;
const IPTC_TAG = 0x83bb;
const PHOTOSHOP_TAG = 0x8649;

const EXIF_HEADER = 'Exif\0\0';

type ParsedEntry = {
  tag: number;
  type: number;
  count: number;
  rawValue: Uint8Array; // exactly 4 bytes, as stored in the entry
  external: Uint8Array | null; // out-of-line value bytes (when length > 4)
  subIfd: ParsedIfd | null; // for kept pointer tags (Exif/Interop)
};

type ParsedIfd = { entries: ParsedEntry[] };

const tiffReader = (bytes: Uint8Array) => {
  const little = readAscii(bytes, 0, 2) === 'II';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    little,
    u16: (o: number) => view.getUint16(o, little),
    u32: (o: number) => view.getUint32(o, little),
  };
};

const parseIfd = (
  bytes: Uint8Array,
  reader: ReturnType<typeof tiffReader>,
  offset: number,
  // pointer tags whose sub-IFDs we descend into and keep
  followTags: Set<number>
): { ifd: ParsedIfd; nextOffset: number; droppedGps: boolean } | null => {
  if (offset + 2 > bytes.length) return null;
  const count = reader.u16(offset);
  const entriesEnd = offset + 2 + count * 12;
  if (entriesEnd + 4 > bytes.length) return null;

  const entries: ParsedEntry[] = [];
  let droppedGps = false;
  for (let i = 0; i < count; i += 1) {
    const e = offset + 2 + i * 12;
    const tag = reader.u16(e);
    const type = reader.u16(e + 2);
    const valueCount = reader.u32(e + 4);
    const rawValue = bytes.subarray(e + 8, e + 12);

    if (tag === GPS_INFO_TAG) {
      droppedGps = true;
      continue; // drop GPS entirely
    }

    const typeSize = TIFF_TYPE_SIZES[type] ?? 0;
    const byteLength = typeSize * valueCount;

    let external: Uint8Array | null = null;
    let subIfd: ParsedIfd | null = null;

    if (followTags.has(tag)) {
      const subOffset = reader.u32(e + 8);
      const sub = parseIfd(bytes, reader, subOffset, new Set([INTEROP_IFD_TAG]));
      if (sub) {
        subIfd = sub.ifd;
        droppedGps ||= sub.droppedGps;
      }
    } else if (byteLength > 4) {
      const valueOffset = reader.u32(e + 8);
      if (valueOffset + byteLength <= bytes.length) {
        external = bytes.slice(valueOffset, valueOffset + byteLength);
      } else {
        external = new Uint8Array(byteLength); // corrupt offset → zero-fill, keep shape
      }
    }

    entries.push({ tag, type, count: valueCount, rawValue: rawValue.slice(), external, subIfd });
  }

  const nextOffset = reader.u32(entriesEnd);
  return { ifd: { entries }, nextOffset, droppedGps };
};

const ifdTableSize = (ifd: ParsedIfd): number => 2 + ifd.entries.length * 12 + 4;

// Serialize a TIFF from a root IFD0, allocating IFD tables first then external
// blobs, fixing every pointer. Returns null if nothing changed.
const serializeTiff = (little: boolean, ifd0: ParsedIfd): Uint8Array => {
  // Collect IFDs in layout order: ifd0, then each sub-IFD (Exif, then Interop).
  const ifdOrder: ParsedIfd[] = [];
  const collect = (ifd: ParsedIfd) => {
    ifdOrder.push(ifd);
    ifd.entries.forEach((entry) => {
      if (entry.subIfd) collect(entry.subIfd);
    });
  };
  collect(ifd0);

  const ifdOffsets = new Map<ParsedIfd, number>();
  let cursor = 8; // after TIFF header
  ifdOrder.forEach((ifd) => {
    ifdOffsets.set(ifd, cursor);
    cursor += ifdTableSize(ifd);
  });

  // External value blocks, word-aligned.
  const externalOffsets = new Map<ParsedEntry, number>();
  ifdOrder.forEach((ifd) => {
    ifd.entries.forEach((entry) => {
      if (entry.external) {
        if (cursor % 2 !== 0) cursor += 1;
        externalOffsets.set(entry, cursor);
        cursor += entry.external.length;
      }
    });
  });

  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  const w16 = (o: number, v: number) => view.setUint16(o, v, little);
  const w32 = (o: number, v: number) => view.setUint32(o, v, little);

  // Header
  out[0] = little ? 0x49 : 0x4d;
  out[1] = little ? 0x49 : 0x4d;
  w16(2, 0x002a);
  w32(4, ifdOffsets.get(ifd0)!);

  ifdOrder.forEach((ifd) => {
    const base = ifdOffsets.get(ifd)!;
    w16(base, ifd.entries.length);
    ifd.entries.forEach((entry, i) => {
      const e = base + 2 + i * 12;
      w16(e, entry.tag);
      w16(e + 2, entry.type);
      w32(e + 4, entry.count);
      if (entry.subIfd) {
        w32(e + 8, ifdOffsets.get(entry.subIfd)!);
      } else if (entry.external) {
        const off = externalOffsets.get(entry)!;
        w32(e + 8, off);
        out.set(entry.external, off);
      } else {
        out.set(entry.rawValue, e + 8);
      }
    });
    w32(base + 2 + ifd.entries.length * 12, 0); // next IFD = 0 (drop chains/thumbnail)
  });

  return out;
};

// Zeroes an IFD and the values it points to.
const blankIfd = (bytes: Uint8Array, offset: number) => {
  const { u16, u32 } = tiffReader(bytes);
  if (offset < 8 || offset + 2 > bytes.length) return;
  const count = u16(offset);
  const end = offset + 2 + count * 12;
  if (end > bytes.length) return;
  for (let entry = offset + 2; entry < end; entry += 12) {
    const size = (TIFF_TYPE_SIZES[u16(entry + 2)] ?? 0) * u32(entry + 4);
    const value = u32(entry + 8);
    if (size > 4 && value >= 8 && value + size <= bytes.length) {
      bytes.fill(0, value, value + size);
    }
  }
  bytes.fill(0, offset, end);
};

// Takes GPS (and the places an XMP, IPTC or Photoshop block names) out of a TIFF in
// place: nothing else moves, so it also serves a whole TIFF file, whose pixels
// are found by their offsets. Says whether there was anything to take out.
const dropTiffGeoInPlace = (bytes: Uint8Array): boolean => {
  if (bytes.length < 8) return false;
  const { little, u16, u32 } = tiffReader(bytes);
  if (u16(2) !== 0x002a) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seen = new Set<number>();
  let changed = false;
  let ifd = u32(4);
  while (ifd >= 8 && ifd + 2 <= bytes.length && !seen.has(ifd)) {
    seen.add(ifd);
    let count = u16(ifd);
    const end = ifd + 2 + count * 12 + 4; // past the offset of the next IFD
    if (end > bytes.length) break;
    for (let i = count - 1; i >= 0; i -= 1) {
      const entry = ifd + 2 + i * 12;
      const tag = u16(entry);
      if (tag === GPS_INFO_TAG) {
        blankIfd(bytes, u32(entry + 8));
        bytes.copyWithin(entry, entry + 12, end);
        bytes.fill(0, end - 12, end);
        count -= 1;
        view.setUint16(ifd, count, little);
        changed = true;
      } else {
        const clean = TIFF_PACKETS.get(tag);
        const start = u32(entry + 8);
        const size = (TIFF_TYPE_SIZES[u16(entry + 2)] ?? 0) * u32(entry + 4);
        if (clean && size > 4 && clean(bytes.subarray(start, start + size))) changed = true;
      }
    }
    ifd = u32(ifd + 2 + count * 12);
  }
  return changed;
};

// Returns rebuilt EXIF TIFF bytes, or null when there is nothing to strip.
const stripExifTiff = (bytes: Uint8Array): Uint8Array | null => {
  try {
    if (bytes.length < 8) return null;
    const reader = tiffReader(bytes);
    if (reader.u16(2) !== 0x002a) return null;
    const parsed = parseIfd(bytes, reader, reader.u32(4), new Set([EXIF_IFD_TAG]));
    if (!parsed) return null;

    // Anything to do? GPS dropped while parsing, or a thumbnail IFD1 chain.
    if (!parsed.droppedGps && parsed.nextOffset === 0) return null;

    return serializeTiff(reader.little, parsed.ifd);
  } catch {
    return null;
  }
};

// An EXIF block that has to keep its length.
const stripExifInPlace = (tiff: Uint8Array): boolean => {
  const dropped = dropTiffGeoInPlace(tiff);
  // What is left to do takes rebuilding: the thumbnail, GPS deeper inside.
  const rebuilt = stripExifTiff(tiff);
  if (!rebuilt || rebuilt.length > tiff.length) return dropped;
  // Zero-fill the freed tail: the IFD chain does not refer to it.
  tiff.fill(0);
  tiff.set(rebuilt);
  return true;
};

// An EXIF payload as it is in a PNG or WebP chunk: some encoders put JPEG's
// `Exif\0\0` before the TIFF there too.
const stripExifChunk = (data: Uint8Array): Uint8Array | null => {
  const start = readAscii(data, 0, EXIF_HEADER.length) === EXIF_HEADER ? EXIF_HEADER.length : 0;
  const tiff = data.slice(start);
  const dropped = dropTiffGeoInPlace(tiff);
  const rebuilt = stripExifTiff(tiff) ?? (dropped ? tiff : null);
  return rebuilt && (start ? concat([data.subarray(0, start), rebuilt]) : rebuilt);
};

// ---------------------------------------------------------------------------
// XMP — drop location-bearing properties, keep the rest of the packet.
// ---------------------------------------------------------------------------

// Coordinates under any prefix (`exif:GPSLatitude`, and what drones write,
// `drone-dji:GpsLatitude`), and the places IPTC and Photoshop name.
const XMP_LOCATION_NAME =
  '(?:[\\w.-]+:(?:G[Pp][Ss]\\w+|Latitude|Longitude)|photoshop:(?:City|State|Country)|' +
  'Iptc4xmp(?:Ext|Core):(?:Location\\w*|CountryCode))';

const XMP_LOCATION_PATTERNS: RegExp[] = [
  new RegExp(`\\s+${XMP_LOCATION_NAME}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'g'),
  new RegExp(`<(${XMP_LOCATION_NAME})(?:\\s[^>]*?)?(?:/>|>[\\s\\S]*?</\\1\\s*>)`, 'g'),
];

const stripXmpLocation = (xmp: string): string | null => {
  let result = xmp;
  let changed = false;
  XMP_LOCATION_PATTERNS.forEach((pattern) => {
    if (pattern.test(result)) {
      changed = true;
      result = result.replace(pattern, '');
    }
  });
  return changed ? result : null;
};

// The same with spaces in their place, where the packet must keep its length.
export const blankXmpLocation = (bytes: Uint8Array): boolean => {
  let changed = false;
  XMP_LOCATION_PATTERNS.forEach((pattern) => {
    // One character for each byte, so that a match's index is a byte's.
    const xmp = new TextDecoder('latin1').decode(bytes);
    Array.from(xmp.matchAll(pattern)).forEach((match) => {
      bytes.fill(0x20, match.index, match.index + match[0].length);
      changed = true;
    });
  });
  return changed;
};

// ---------------------------------------------------------------------------
// IPTC — the places a caption names, in the block Photoshop introduced.
// ---------------------------------------------------------------------------

// Of record 2: content location code and name, city, sublocation, state,
// country code and country.
const IPTC_PLACES = new Set([26, 27, 90, 92, 95, 100, 101]);

// Closes up what is left and fills the end with zeros, which end the block.
const dropIptcPlaces = (bytes: Uint8Array): boolean => {
  let read = 0;
  let write = 0;
  while (read + 5 <= bytes.length && bytes[read] === 0x1c) {
    const length = bytes[read + 3] * 256 + bytes[read + 4];
    const end = read + 5 + length;
    // The top bit says that a longer length follows: no place's name does.
    if (length >= 0x8000 || end > bytes.length) break;
    if (bytes[read + 1] !== 2 || !IPTC_PLACES.has(bytes[read + 2])) {
      bytes.copyWithin(write, read, end);
      write += end - read;
    }
    read = end;
  }
  if (read === write) return false;
  bytes.copyWithin(write, read);
  bytes.fill(0, bytes.length - (read - write));
  return true;
};

const cleanPhotoshop = (bytes: Uint8Array): boolean => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let changed = false;
  let offset = 0;
  while (offset + 12 <= bytes.length && readAscii(bytes, offset, 4) === '8BIM') {
    const id = view.getUint16(offset + 4, false);
    // A name with its length before it, then the size, both on even offsets.
    const size = offset + 6 + 2 * Math.ceil((bytes[offset + 6] + 1) / 2);
    if (size + 4 > bytes.length) break;
    const start = size + 4;
    const end = start + view.getUint32(size, false);
    if (end > bytes.length) break;
    const clean = PHOTOSHOP_BLOCKS.get(id);
    if (clean?.(bytes.subarray(start, end))) changed = true;
    offset = end + (end % 2 === offset % 2 ? 0 : 1);
  }
  return changed;
};

const PHOTOSHOP_BLOCKS = new Map<number, (bytes: Uint8Array) => boolean>([
  [0x0404, dropIptcPlaces],
  [0x0422, stripExifInPlace],
  [0x0424, blankXmpLocation],
]);

const TIFF_PACKETS = new Map<number, (bytes: Uint8Array) => boolean>([
  [XMP_TAG, blankXmpLocation],
  [IPTC_TAG, dropIptcPlaces],
  [PHOTOSHOP_TAG, cleanPhotoshop],
]);

// ---------------------------------------------------------------------------
// JPEG — every block keeps its length: what comes after the main picture (a
// gain map, the film of a motion photo) is found by its offset.
// ---------------------------------------------------------------------------

const XMP_NS = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_EXTENSION_NS = 'http://ns.adobe.com/xmp/extension/\0';
// After it come the packet's checksum, its size and the offset in it.
const XMP_EXTENSION_HEAD = XMP_EXTENSION_NS.length + 40;
const PHOTOSHOP_HEADER = 'Photoshop 3.0\0';

const cleanJpegBlock = (marker: number, data: Uint8Array): boolean => {
  const starts = (header: string) => readAscii(data, 0, header.length) === header;
  if (marker === 0xe1) {
    if (starts(EXIF_HEADER)) return stripExifInPlace(data.subarray(EXIF_HEADER.length));
    if (starts(XMP_NS)) return blankXmpLocation(data.subarray(XMP_NS.length));
    if (starts(XMP_EXTENSION_NS)) return blankXmpLocation(data.subarray(XMP_EXTENSION_HEAD));
  }
  if (marker === 0xed && starts(PHOTOSHOP_HEADER)) {
    return cleanPhotoshop(data.subarray(PHOTOSHOP_HEADER.length));
  }
  return false;
};

// Cleans the picture that starts at `start`, and says where it ends.
const cleanJpeg = (bytes: Uint8Array, start: number): { changed: boolean; end: number } => {
  let offset = start + 2; // SOI
  let changed = false;
  while (offset + 4 <= bytes.length) {
    const marker = bytes[offset + 1];
    if (bytes[offset] !== 0xff) break;
    if (marker === 0xd9) return { changed, end: offset + 2 };
    if (marker === 0xff) {
      offset += 1; // any number of fill bytes may stand before a marker
    } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2; // without a length
    } else {
      const end = offset + 2 + bytes[offset + 2] * 256 + bytes[offset + 3];
      if (end > bytes.length) break;
      if (cleanJpegBlock(marker, bytes.subarray(offset + 4, end))) changed = true;
      offset = end;
      if (marker === 0xda) {
        // The scan: up to the next marker that is not part of it.
        while (
          offset + 1 < bytes.length &&
          (bytes[offset] !== 0xff ||
            bytes[offset + 1] === 0 ||
            (bytes[offset + 1] >= 0xd0 && bytes[offset + 1] <= 0xd7))
        ) {
          offset += 1;
        }
      }
    }
  }
  const ended = bytes[offset] === 0xff && bytes[offset + 1] === 0xd9;
  return { changed, end: ended ? offset + 2 : bytes.length };
};

const indexOfBytes = (bytes: Uint8Array, wanted: number[], from: number): number => {
  const [first] = wanted;
  for (let at = bytes.indexOf(first, from); at >= 0; at = bytes.indexOf(first, at + 1)) {
    let same = 1;
    while (same < wanted.length && bytes[at + same] === wanted[same]) same += 1;
    if (same === wanted.length) return at;
  }
  return -1;
};

const JPEG_START = [0xff, 0xd8, 0xff];
const FILM_START = [0x66, 0x74, 0x79, 0x70]; // ftyp

type Range = { start: number; end: number };

// Cleans a JPEG and the pictures after it, and says where films are among them.
const cleanJpegFile = (bytes: Uint8Array): { changed: boolean; films: Range[] } => {
  const films: Range[] = [];
  let { changed, end } = cleanJpeg(bytes, 0);
  while (end < bytes.length) {
    const picture = indexOfBytes(bytes, JPEG_START, end);
    const film = indexOfBytes(bytes, FILM_START, end + 4) - 4;
    if (film >= 0 && (picture < 0 || film < picture)) {
      let box = readIsoBox(bytes, film, bytes.length);
      end = film + 8;
      while (box && /^[\w ]{4}$/.test(box.type)) {
        end = box.end;
        box = readIsoBox(bytes, end, bytes.length);
      }
      films.push({ start: film, end });
    } else if (picture >= 0) {
      const next = cleanJpeg(bytes, picture);
      if (next.changed) changed = true;
      end = next.end;
    } else {
      break;
    }
  }
  return { changed, films };
};

const stripJpegGeo = (bytes: Uint8Array): Uint8Array | null => {
  const out = bytes.slice();
  return cleanJpegFile(out).changed ? out : null;
};

// ---------------------------------------------------------------------------
// GIF — an XMP packet stands between its header and 258 bytes that lead every
// reader to its end, or in blocks of up to 255 bytes like other data.
// ---------------------------------------------------------------------------

const GIF_XMP = [0x21, 0xff, 0x0b, ...new TextEncoder().encode('XMP DataXMP')];

const stripGifGeo = (bytes: Uint8Array): Uint8Array | null => {
  const out = bytes.slice();
  let changed = false;
  let at = indexOfBytes(out, GIF_XMP, 0);
  while (at >= 0) {
    const start = at + GIF_XMP.length;
    if (out[start] === 0x3c) {
      const trailer = indexOfBytes(out, [0x01, 0xff, 0xfe, 0xfd], start);
      const end = trailer < 0 ? start : trailer;
      if (blankXmpLocation(out.subarray(start, end))) changed = true;
    } else {
      const blocks: Uint8Array[] = [];
      let block = start;
      while (out[block]) {
        blocks.push(out.subarray(block + 1, block + 1 + out[block]));
        block += 1 + out[block];
      }
      const packet = concat(blocks);
      if (blankXmpLocation(packet)) {
        changed = true;
        let read = 0;
        blocks.forEach((data) => {
          data.set(packet.subarray(read, read + data.length));
          read += data.length;
        });
      }
    }
    at = indexOfBytes(out, GIF_XMP, start);
  }
  return changed ? out : null;
};

// ---------------------------------------------------------------------------
// PNG — rebuild the eXIf chunk (drop GPS), strip GPS XMP from the iTXt XMP
// packet, keep all other text chunks (cards / generation metadata) intact.
// EXIF or XMP inside a compressed or hex-encoded text chunk is dropped whole.
// ---------------------------------------------------------------------------

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crc32Table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const buildPngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  const typeBytes = new TextEncoder().encode(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcRegion = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcRegion), false);
  return out;
};

// Those, and a coordinate in a text chunk of its own (`exif:GPSLatitude`).
const PNG_PLACE_KEYWORD = /^raw profile type (?:exif|app1|xmp|iptc|8bim)$|^(?:[\w.-]+:)?gps/;

const stripPngGeo = (bytes: Uint8Array): Uint8Array | null => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;
  let changed = false;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const chunkEnd = dataStart + length + 4;
    if (chunkEnd > bytes.length) break;
    const data = bytes.subarray(dataStart, dataStart + length);

    if (type === 'eXIf') {
      const rebuilt = stripExifChunk(data);
      if (rebuilt) {
        changed = true;
        out.push(buildPngChunk('eXIf', rebuilt));
      } else {
        out.push(bytes.subarray(offset, chunkEnd));
      }
    } else if (
      (type === 'iTXt' && isXmpITxt(data) && data[data.indexOf(0) + 1] !== 0) ||
      ((type === 'tEXt' || type === 'zTXt' || type === 'iTXt') &&
        PNG_PLACE_KEYWORD.test(readPngKeyword(data, 0, data.length)))
    ) {
      changed = true;
    } else if (type === 'iTXt' && isXmpITxt(data)) {
      const rebuilt = stripXmpFromITxt(data);
      if (rebuilt) {
        changed = true;
        out.push(buildPngChunk('iTXt', rebuilt));
      } else {
        out.push(bytes.subarray(offset, chunkEnd));
      }
    } else {
      out.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }

  if (!changed) return null;
  out.push(bytes.subarray(offset));
  return concat(out);
};

const isXmpITxt = (data: Uint8Array): boolean => {
  const nul = data.indexOf(0);
  if (nul < 0) return false;
  return readAscii(data, 0, nul) === 'XML:com.adobe.xmp';
};

// iTXt layout: keyword\0 compFlag compMethod langTag\0 translatedKeyword\0 text
const stripXmpFromITxt = (data: Uint8Array): Uint8Array | null => {
  const kwEnd = data.indexOf(0);
  if (kwEnd < 0) return null;
  const langStart = kwEnd + 3;
  const langEnd = data.indexOf(0, langStart);
  if (langEnd < 0) return null;
  const transEnd = data.indexOf(0, langEnd + 1);
  if (transEnd < 0) return null;
  const textStart = transEnd + 1;
  const xmp = new TextDecoder('utf-8').decode(data.subarray(textStart));
  const stripped = stripXmpLocation(xmp);
  if (stripped === null) return null;
  const head = data.subarray(0, textStart);
  const body = new TextEncoder().encode(stripped);
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
};

// ---------------------------------------------------------------------------
// WebP (extended VP8X container) — rebuild EXIF / XMP RIFF chunks.
// ---------------------------------------------------------------------------

const stripWebpGeo = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Uint8Array[] = [];
  let offset = 12; // after RIFF header + 'WEBP'
  let changed = false;

  while (offset + 8 <= bytes.length) {
    const type = readAscii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const padded = length + (length % 2);
    const chunkEnd = dataStart + padded;
    if (dataStart + length > bytes.length) break;
    const data = bytes.subarray(dataStart, dataStart + length);

    if (type === 'EXIF') {
      const rebuilt = stripExifChunk(data);
      if (rebuilt) {
        changed = true;
        out.push(buildRiffChunk('EXIF', rebuilt));
      } else {
        out.push(bytes.subarray(offset, chunkEnd));
      }
    } else if (type === 'XMP ') {
      const xmp = new TextDecoder('utf-8').decode(data);
      const stripped = stripXmpLocation(xmp);
      if (stripped !== null) {
        changed = true;
        out.push(buildRiffChunk('XMP ', new TextEncoder().encode(stripped)));
      } else {
        out.push(bytes.subarray(offset, chunkEnd));
      }
    } else {
      out.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }

  if (!changed) return null;
  if (offset < bytes.length) out.push(bytes.subarray(offset));

  const body = concat(out);
  const riff = new Uint8Array(12 + body.length);
  const rv = new DataView(riff.buffer);
  riff.set(new TextEncoder().encode('RIFF'), 0);
  rv.setUint32(4, body.length + 4, true);
  riff.set(new TextEncoder().encode('WEBP'), 8);
  riff.set(body, 12);
  return riff;
};

const buildRiffChunk = (type: string, data: Uint8Array): Uint8Array => {
  const padded = data.length + (data.length % 2);
  const out = new Uint8Array(8 + padded);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode(type), 0);
  view.setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
};

// ---------------------------------------------------------------------------
// HEIC / HEIF / AVIF (ISOBMFF) — locate the `Exif` and XMP metadata items and
// rewrite them in place, dropping the GPS IFD and the location properties. The
// rewrite is kept to the *exact* same byte length (padded), so every `iloc`
// extent and downstream box offset stays valid without rebuilding the container.
// Camera/lens EXIF, the image data, and every other box are untouched.
// ---------------------------------------------------------------------------

// Read a big-endian unsigned integer of 0/1/2/4/8 bytes. 8-byte values are
// clamped through Number (offsets never approach 2^53 in practice).
const readUintBE = (bytes: Uint8Array, offset: number, size: number): number => {
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + bytes[offset + i];
  return value;
};

type IsoBox = { type: string; dataStart: number; dataEnd: number; end: number };

const readIsoBox = (bytes: Uint8Array, offset: number, limit: number): IsoBox | null => {
  if (offset + 8 > limit) return null;
  let size = readUintBE(bytes, offset, 4);
  const type = readAscii(bytes, offset + 4, 4);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    size = readUintBE(bytes, offset + 8, 8);
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset; // extends to the end of the container
  }
  const end = offset + size;
  if (size < headerSize || end > limit) return null;
  return { type, dataStart: offset + headerSize, dataEnd: end, end };
};

const findChildBox = (
  bytes: Uint8Array,
  start: number,
  end: number,
  wanted: string
): IsoBox | null => {
  let offset = start;
  while (offset + 8 <= end) {
    const box = readIsoBox(bytes, offset, end);
    if (!box) return null;
    if (box.type === wanted) return box;
    offset = box.end;
  }
  return null;
};

type MetadataItem = { id: number; type: 'Exif' | 'mime' };

// The `Exif` and `mime` (XMP) items of the item-info box (`iinf` → `infe`).
const findMetadataItems = (bytes: Uint8Array, iinf: IsoBox): MetadataItem[] => {
  const items: MetadataItem[] = [];
  // iinf FullBox: version(1) flags(3) then entry_count (u16 v0, else u32).
  let offset = iinf.dataStart + 4 + (bytes[iinf.dataStart] === 0 ? 2 : 4);
  while (offset + 8 <= iinf.dataEnd) {
    const box = readIsoBox(bytes, offset, iinf.dataEnd);
    if (!box) break;
    const version = bytes[box.dataStart];
    if (box.type === 'infe' && version >= 2) {
      const idSize = version === 2 ? 2 : 4;
      const id = readUintBE(bytes, box.dataStart + 4, idSize);
      // The type follows item_protection_index.
      const type = readAscii(bytes, box.dataStart + 4 + idSize + 2, 4);
      if (type === 'Exif' || type === 'mime') items.push({ id, type });
    }
    offset = box.end;
  }
  return items;
};

type Extent = { offset: number; length: number };

// Resolve where an item's bytes are from the item-location box (`iloc`): in the
// file (construction_method 0) or in the `idat` box (1). Returns null when they
// are anywhere else.
const findItemExtents = (
  bytes: Uint8Array,
  iloc: IsoBox,
  idat: IsoBox | null,
  targetItemId: number
): Extent[] | null => {
  const version = bytes[iloc.dataStart];
  let p = iloc.dataStart + 4;
  const offsetSize = bytes[p] >> 4;
  const lengthSize = bytes[p] & 0x0f;
  const baseOffsetSize = bytes[p + 1] >> 4;
  const indexSize = bytes[p + 1] & 0x0f; // v1/v2 only
  p += 2;
  const itemCount = version < 2 ? readUintBE(bytes, p, 2) : readUintBE(bytes, p, 4);
  p += version < 2 ? 2 : 4;

  for (let i = 0; i < itemCount; i += 1) {
    const itemId = version < 2 ? readUintBE(bytes, p, 2) : readUintBE(bytes, p, 4);
    p += version < 2 ? 2 : 4;
    let constructionMethod = 0;
    if (version === 1 || version === 2) {
      constructionMethod = readUintBE(bytes, p, 2) & 0x0f;
      p += 2;
    }
    p += 2; // data_reference_index
    const baseOffset = readUintBE(bytes, p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = readUintBE(bytes, p, 2);
    p += 2;

    const extents: Extent[] = [];
    for (let e = 0; e < extentCount; e += 1) {
      if ((version === 1 || version === 2) && indexSize > 0) p += indexSize;
      const extentOffset = readUintBE(bytes, p, offsetSize);
      p += offsetSize;
      const extentLength = readUintBE(bytes, p, lengthSize);
      p += lengthSize;
      extents.push({ offset: baseOffset + extentOffset, length: extentLength });
    }

    if (itemId === targetItemId) {
      const start = constructionMethod === 1 ? idat?.dataStart : 0;
      if (constructionMethod > 1 || start === undefined) return null;
      const placed = extents.map(({ offset, length }) => ({
        offset: start + offset,
        // A length of 0 means all there is.
        length:
          length || (constructionMethod === 1 ? idat!.dataEnd : bytes.length) - start - offset,
      }));
      return placed.every(({ offset, length }) => length > 0 && offset + length <= bytes.length)
        ? placed
        : null;
    }
  }
  return null;
};

const stripHeicGeo = (bytes: Uint8Array): Uint8Array | null => {
  const meta = findChildBox(bytes, 0, bytes.length, 'meta');
  if (!meta) return null;
  // `meta` is a FullBox: skip its version/flags before iterating children.
  const metaChildStart = meta.dataStart + 4;
  const iinf = findChildBox(bytes, metaChildStart, meta.dataEnd, 'iinf');
  const iloc = findChildBox(bytes, metaChildStart, meta.dataEnd, 'iloc');
  if (!iinf || !iloc) return null;

  const idat = findChildBox(bytes, metaChildStart, meta.dataEnd, 'idat');

  const out = bytes.slice();
  let changed = false;
  findMetadataItems(bytes, iinf).forEach(({ id, type }) => {
    const extents = findItemExtents(bytes, iloc, idat, id);
    if (!extents) return;
    const payload = concat(
      extents.map(({ offset, length }) => bytes.subarray(offset, offset + length))
    );
    if (!(type === 'Exif' ? stripExifItem(payload) : blankXmpLocation(payload))) return;
    changed = true;
    let read = 0;
    extents.forEach(({ offset, length }) => {
      out.set(payload.subarray(read, read + length), offset);
      read += length;
    });
  });
  return changed ? out : null;
};

// Exif item payload: uint32 exif_tiff_header_offset, then the TIFF block.
const stripExifItem = (payload: Uint8Array): boolean => {
  if (payload.length < 4) return false;
  const tiff = payload.subarray(Math.min(4 + readUintBE(payload, 0, 4), payload.length));
  return stripExifInPlace(tiff);
};

// ---------------------------------------------------------------------------

const concat = (parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  parts.forEach((p) => {
    out.set(p, pos);
    pos += p.length;
  });
  return out;
};

export const stripGeoMetadataBytes = (bytes: Uint8Array, format: string): Uint8Array | null => {
  try {
    if (format === 'jpeg') return stripJpegGeo(bytes);
    if (format === 'gif') return stripGifGeo(bytes);
    if (format === 'png') return stripPngGeo(bytes);
    if (format === 'webp') return stripWebpGeo(bytes);
    if (format === 'heic' || format === 'avif') return stripHeicGeo(bytes);
    if (format === 'tiff') {
      const copy = bytes.slice();
      return dropTiffGeoInPlace(copy) ? copy : null;
    }
    return null;
  } catch {
    return null;
  }
};

// Where films are inside a picture's file, as in a motion photo.
export const filmsInPicture = (bytes: Uint8Array, format: string): Range[] => {
  try {
    if (format === 'jpeg') return cleanJpegFile(bytes.slice()).films;
    if (format !== 'heic') return [];
    const films: Range[] = [];
    let box = readIsoBox(bytes, 0, bytes.length);
    while (box) {
      if (box.type === 'mpvd') films.push({ start: box.dataStart, end: box.dataEnd });
      box = readIsoBox(bytes, box.end, bytes.length);
    }
    return films;
  } catch {
    return [];
  }
};
