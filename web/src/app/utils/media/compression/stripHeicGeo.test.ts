/* eslint-disable no-bitwise */

import assert from 'node:assert/strict';
import test from 'node:test';
import { stripGeoMetadataBytes } from './stripMetadata';

// --- tiny byte builders -----------------------------------------------------

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  parts.forEach((p) => {
    out.set(p, o);
    o += p.length;
  });
  return out;
};
const u16be = (n: number) => Uint8Array.of((n >>> 8) & 255, n & 255);
const u32be = (n: number) => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const u16le = (n: number) => Uint8Array.of(n & 255, (n >>> 8) & 255);
const u32le = (n: number) => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255);
const ascii = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));

const box = (type: string, payload: Uint8Array) => concat(u32be(8 + payload.length), ascii(type), payload);
const fullbox = (type: string, version: number, flags: number, payload: Uint8Array) =>
  box(type, concat(Uint8Array.of(version), u32be(flags).subarray(1), payload));

// A minimal little-endian TIFF: IFD0 with an optional GPS pointer (0x8825) plus
// a Make tag (0x010F). When `withGps` is true a GPS sub-IFD is included.
const buildTiff = (withGps: boolean): Uint8Array => {
  const makeEntry = concat(u16le(0x010f), u16le(2), u32le(3), Uint8Array.of(0x43, 0x78, 0, 0)); // "Cx\0"
  if (!withGps) {
    const ifd0 = concat(u16le(1), makeEntry, u32le(0));
    return concat(ascii('II'), u16le(0x2a), u32le(8), ifd0);
  }
  // Header(8) + IFD0(count2 + 2 entries*12 + next4 = 30) → GPS IFD at 38.
  const gpsIfdOffset = 8 + 2 + 12 * 2 + 4;
  const gpsEntry = concat(u16le(0x8825), u16le(4), u32le(1), u32le(gpsIfdOffset));
  const ifd0 = concat(u16le(2), gpsEntry, makeEntry, u32le(0));
  const gpsRefEntry = concat(u16le(0x0001), u16le(2), u32le(2), Uint8Array.of(0x4e, 0, 0, 0)); // "N\0"
  const gpsIfd = concat(u16le(1), gpsRefEntry, u32le(0));
  return concat(ascii('II'), u16le(0x2a), u32le(8), ifd0, gpsIfd);
};

// Assemble ftyp + meta(iinf/iloc, single Exif item) + mdat(exif payload).
const buildHeic = (tiff: Uint8Array): { file: Uint8Array; payloadOffset: number; payloadLength: number } => {
  const exifPayload = concat(u32be(0), tiff); // exif_tiff_header_offset=0, then TIFF
  const ftyp = box('ftyp', concat(ascii('heic'), u32be(0), ascii('mif1')));

  const infe = fullbox(
    'infe',
    2,
    0,
    concat(u16be(1), u16be(0), ascii('Exif'), Uint8Array.of(0))
  );
  const iinf = fullbox('iinf', 0, 0, concat(u16be(1), infe));

  const buildMeta = (extentOffset: number): Uint8Array => {
    const ilocItem = concat(
      u16be(1), // item_ID
      u16be(0), // construction_method (v1)
      u16be(0), // data_reference_index
      // base_offset: 0 bytes (base_offset_size = 0)
      u16be(1), // extent_count
      u32be(extentOffset),
      u32be(exifPayload.length)
    );
    const iloc = fullbox('iloc', 1, 0, concat(Uint8Array.of(0x44), Uint8Array.of(0x00), u16be(1), ilocItem));
    return fullbox('meta', 0, 0, concat(iinf, iloc));
  };

  const metaLen = buildMeta(0).length;
  const payloadOffset = ftyp.length + metaLen + 8; // + mdat header
  const meta = buildMeta(payloadOffset);
  const mdat = box('mdat', exifPayload);
  return { file: concat(ftyp, meta, mdat), payloadOffset, payloadLength: exifPayload.length };
};

// Read the IFD0 tag list from an Exif payload (u32 header offset + TIFF).
const readIfd0Tags = (payload: Uint8Array): number[] => {
  const headerOffset = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false);
  const tiff = payload.subarray(4 + headerOffset);
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const little = tiff[0] === 0x49;
  const ifd0 = view.getUint32(4, little);
  const count = view.getUint16(ifd0, little);
  const tags: number[] = [];
  for (let i = 0; i < count; i += 1) tags.push(view.getUint16(ifd0 + 2 + i * 12, little));
  return tags;
};

test('stripHeicGeo drops the GPS IFD, keeps other EXIF, preserves byte length', () => {
  const { file, payloadOffset, payloadLength } = buildHeic(buildTiff(true));
  assert.ok(readIfd0Tags(file.subarray(payloadOffset, payloadOffset + payloadLength)).includes(0x8825));

  const out = stripGeoMetadataBytes(file, 'heic');
  assert.ok(out, 'expected a rewritten buffer');
  assert.equal(out.length, file.length, 'byte length must be preserved');

  const tags = readIfd0Tags(out.subarray(payloadOffset, payloadOffset + payloadLength));
  assert.ok(!tags.includes(0x8825), 'GPS pointer must be gone');
  assert.ok(tags.includes(0x010f), 'Make tag must survive');
});

test('stripHeicGeo returns null when there is no GPS to strip', () => {
  const { file } = buildHeic(buildTiff(false));
  assert.equal(stripGeoMetadataBytes(file, 'heic'), null);
});

test('stripHeicGeo returns null for non-HEIC / garbage input', () => {
  assert.equal(stripGeoMetadataBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 'heic'), null);
});
