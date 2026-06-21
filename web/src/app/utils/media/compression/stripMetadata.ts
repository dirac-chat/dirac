/* eslint-disable no-bitwise, no-continue, no-use-before-define */

// Unconditional, lossless geo-data stripping. Removes the GPS IFD, embedded
// EXIF thumbnail (which can itself carry geo), and location XMP properties from
// JPEG / PNG / WebP containers WITHOUT re-encoding pixels. Camera/lens/exposure
// EXIF and PNG text chunks (character cards / AI-gen payloads) are preserved.
//
// See docs/image-compression-spec.md → Metadata policy.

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
): { ifd: ParsedIfd; nextOffset: number } | null => {
  if (offset + 2 > bytes.length) return null;
  const count = reader.u16(offset);
  const entriesEnd = offset + 2 + count * 12;
  if (entriesEnd + 4 > bytes.length) return null;

  const entries: ParsedEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const e = offset + 2 + i * 12;
    const tag = reader.u16(e);
    const type = reader.u16(e + 2);
    const valueCount = reader.u32(e + 4);
    const rawValue = bytes.subarray(e + 8, e + 12);

    if (tag === GPS_INFO_TAG) continue; // drop GPS entirely

    const typeSize = TIFF_TYPE_SIZES[type] ?? 0;
    const byteLength = typeSize * valueCount;

    let external: Uint8Array | null = null;
    let subIfd: ParsedIfd | null = null;

    if (followTags.has(tag)) {
      const subOffset = reader.u32(e + 8);
      const sub = parseIfd(bytes, reader, subOffset, new Set([INTEROP_IFD_TAG]));
      if (sub) subIfd = sub.ifd;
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
  return { ifd: { entries }, nextOffset };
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

// Returns rebuilt EXIF TIFF bytes, or null when there is nothing to strip.
const stripExifTiff = (bytes: Uint8Array): Uint8Array | null => {
  try {
    if (bytes.length < 8) return null;
    const reader = tiffReader(bytes);
    if (reader.u16(2) !== 0x002a) return null;
    const ifd0Offset = reader.u32(4);
    const parsed = parseIfd(bytes, reader, ifd0Offset, new Set([EXIF_IFD_TAG]));
    if (!parsed) return null;

    // Anything to do? GPS present (already dropped during parse if the count
    // shrank) OR a thumbnail IFD1 chain exists.
    const hadThumbnail = parsed.nextOffset !== 0;
    // Detect GPS removal by re-reading the raw entry count vs parsed entries.
    const rawCount = reader.u16(ifd0Offset);
    const hadGps = rawCount !== parsed.ifd.entries.length;
    if (!hadGps && !hadThumbnail) return null;

    return serializeTiff(reader.little, parsed.ifd);
  } catch {
    return null; // never throw — fall back to original bytes
  }
};

// ---------------------------------------------------------------------------
// XMP — drop location-bearing properties, keep the rest of the packet.
// ---------------------------------------------------------------------------

const XMP_LOCATION_PATTERNS: RegExp[] = [
  /\s+exif:GPS[A-Za-z]+="[^"]*"/g,
  /<exif:GPS[A-Za-z]+>[\s\S]*?<\/exif:GPS[A-Za-z]+>/g,
  /\s+(?:Iptc4xmpExt|Iptc4xmpCore):Location[A-Za-z]*="[^"]*"/g,
  /<(?:Iptc4xmpExt|Iptc4xmpCore):Location[A-Za-z]*>[\s\S]*?<\/(?:Iptc4xmpExt|Iptc4xmpCore):Location[A-Za-z]*>/g,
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

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

const EXIF_HEADER = 'Exif\0\0';
const XMP_NS = 'http://ns.adobe.com/xap/1.0/\0';

const stripJpegGeo = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const segments: Uint8Array[] = [bytes.subarray(0, 2)]; // SOI
  let offset = 2;
  let changed = false;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    // SOS (0xDA) — rest is entropy-coded scan data; copy verbatim and stop.
    if (marker === 0xda) {
      segments.push(bytes.subarray(offset));
      offset = bytes.length;
      break;
    }
    // Standalone markers without length (RSTn, TEM) — shouldn't appear here.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segments.push(bytes.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }
    const length = view.getUint16(offset + 2, false);
    const segStart = offset;
    const segEnd = offset + 2 + length;
    if (segEnd > bytes.length) break;
    const dataStart = offset + 4;
    const data = bytes.subarray(dataStart, segEnd);

    if (marker === 0xe1 && readAscii(data, 0, 6) === EXIF_HEADER) {
      const tiff = data.subarray(6);
      const rebuilt = stripExifTiff(tiff);
      if (rebuilt) {
        changed = true;
        const payload = new Uint8Array(6 + rebuilt.length);
        payload.set(new TextEncoder().encode(EXIF_HEADER), 0);
        payload.set(rebuilt, 6);
        segments.push(buildJpegSegment(0xe1, payload));
      } else {
        segments.push(bytes.subarray(segStart, segEnd));
      }
    } else if (marker === 0xe1 && readAscii(data, 0, XMP_NS.length) === XMP_NS) {
      const xmp = new TextDecoder('utf-8').decode(data.subarray(XMP_NS.length));
      const stripped = stripXmpLocation(xmp);
      if (stripped !== null) {
        changed = true;
        const enc = new TextEncoder();
        const head = enc.encode(XMP_NS);
        const body = enc.encode(stripped);
        const payload = new Uint8Array(head.length + body.length);
        payload.set(head, 0);
        payload.set(body, head.length);
        segments.push(buildJpegSegment(0xe1, payload));
      } else {
        segments.push(bytes.subarray(segStart, segEnd));
      }
    } else {
      segments.push(bytes.subarray(segStart, segEnd));
    }
    offset = segEnd;
  }

  if (offset < bytes.length) segments.push(bytes.subarray(offset));
  if (!changed) return null;
  return concat(segments);
};

const buildJpegSegment = (marker: number, payload: Uint8Array): Uint8Array => {
  const length = payload.length + 2;
  const seg = new Uint8Array(payload.length + 4);
  seg[0] = 0xff;
  seg[1] = marker;
  seg[2] = (length >> 8) & 0xff;
  seg[3] = length & 0xff;
  seg.set(payload, 4);
  return seg;
};

// ---------------------------------------------------------------------------
// PNG — rebuild the eXIf chunk (drop GPS), strip GPS XMP from the iTXt XMP
// packet, keep all other text chunks (cards / generation metadata) intact.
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

const crc32 = (bytes: Uint8Array): number => {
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
      const rebuilt = stripExifTiff(data);
      if (rebuilt) {
        changed = true;
        out.push(buildPngChunk('eXIf', rebuilt));
      } else {
        out.push(bytes.subarray(offset, chunkEnd));
      }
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
  const compFlag = data[kwEnd + 1];
  if (compFlag !== 0) return null; // compressed XMP — leave alone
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
      const rebuilt = stripExifTiff(data);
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
    if (format === 'png') return stripPngGeo(bytes);
    if (format === 'webp') return stripWebpGeo(bytes);
    return null;
  } catch {
    return null;
  }
};

// Returns a new File with geo data removed, or the original when there was
// nothing to strip (so we never re-wrap / re-encode unnecessarily).
export const stripGeoMetadata = async (file: File, format: string): Promise<File> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const stripped = stripGeoMetadataBytes(bytes, format);
  if (!stripped) return file;
  return new File([stripped as unknown as BlobPart], file.name, { type: file.type });
};
