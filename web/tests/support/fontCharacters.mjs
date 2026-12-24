/* eslint-disable no-bitwise -- the format's own flags and numbers */
// The characters a WOFF2 font has a glyph for, from its character map
// (`cmap`), which the format keeps as it is in OpenType.

import { brotliDecompressSync } from 'node:zlib';

/** Tables the format names by a number (WOFF 2.0, 4.1); 63 is followed by the name. */
const KNOWN = (
  'cmap head hhea hmtx maxp name OS/2 post cvt  fpgm glyf loca prep CFF  VORG EBDT EBLC gasp ' +
  'hdmx kern LTSH PCLT VDMX vhea vmtx BASE GDEF GPOS GSUB EBSC JSTF MATH CBDT CBLC COLR CPAL ' +
  'SVG  sbix acnt avar bdat bloc bsln cvar fdsc feat fmtx fvar gvar hsty just lcar mort morx ' +
  'opbd prop trak Zapf Silf Glat Gloc Feat Sill'
)
  .match(/.{4}(?: |$)/g)
  .map((tag) => tag.slice(0, 4));

/** The bytes of the font's `cmap` table. */
const characterMap = (/** @type {Buffer} */ font) => {
  if (font.toString('latin1', 0, 4) !== 'wOF2') throw new Error('Not a WOFF2 font');
  const tables = font.readUInt16BE(12);
  const compressed = font.readUInt32BE(20);
  let at = 48;
  const number = () => {
    let value = 0;
    for (;;) {
      const byte = font[at];
      at += 1;
      value = value * 128 + (byte & 127);
      if (byte < 128) return value;
    }
  };
  let offset = 0;
  let found;
  for (let table = 0; table < tables; table += 1) {
    const flags = font[at];
    at += 1;
    let tag = KNOWN[flags & 63];
    if ((flags & 63) === 63) {
      tag = font.toString('latin1', at, at + 4);
      at += 4;
    }
    const original = number();
    // Outlines are rewritten unless their version says otherwise (3), the others when it does.
    const version = flags >> 6;
    const rewritten = tag === 'glyf' || tag === 'loca' ? version !== 3 : version !== 0;
    const length = rewritten ? number() : original;
    if (tag === 'cmap') found = [offset, length];
    offset += length;
  }
  if (!found) throw new Error('The font has no character map');
  const data = brotliDecompressSync(font.subarray(at, at + compressed));
  return data.subarray(found[0], found[0] + found[1]);
};

/** The characters the font draws, as code points in rising order. */
export const fontCharacters = (/** @type {Buffer} */ font) => {
  const map = characterMap(font);
  /** @type {Set<number>} */
  const drawn = new Set();
  const count = map.readUInt16BE(2);
  for (let record = 0; record < count; record += 1) {
    const at = map.readUInt32BE(4 + record * 8 + 4);
    const format = map.readUInt16BE(at);
    // Platform 1 is the Macintosh's own encoding, which no browser reads.
    if (map.readUInt16BE(4 + record * 8) === 1) {
      // Nothing of it counts.
    } else if (format === 12) {
      const groups = map.readUInt32BE(at + 12);
      for (let group = 0; group < groups; group += 1) {
        const from = at + 16 + group * 12;
        const first = map.readUInt32BE(from);
        const last = map.readUInt32BE(from + 4);
        const glyph = map.readUInt32BE(from + 8);
        for (let code = first; code <= last; code += 1) {
          if (glyph + code - first !== 0) drawn.add(code);
        }
      }
    } else if (format === 4) {
      const segments = map.readUInt16BE(at + 6) / 2;
      const ends = at + 14;
      const starts = ends + segments * 2 + 2;
      const deltas = starts + segments * 2;
      const offsets = deltas + segments * 2;
      for (let segment = 0; segment < segments; segment += 1) {
        const first = map.readUInt16BE(starts + segment * 2);
        const last = map.readUInt16BE(ends + segment * 2);
        const delta = map.readUInt16BE(deltas + segment * 2);
        // Counted from where it stands itself, to the segment's list of glyphs.
        const listed = offsets + segment * 2;
        const offset = map.readUInt16BE(listed);
        for (let code = first; code <= last; code += 1) {
          let glyph = offset ? map.readUInt16BE(listed + offset + (code - first) * 2) : code;
          if (!offset || glyph !== 0) glyph = (glyph + delta) & 0xffff;
          // Glyph 0 is what a font shows for a character it lacks.
          if (code !== 0xffff && glyph !== 0) drawn.add(code);
        }
      }
    } else if (format !== 14) {
      throw new Error(`Cannot read a character map of format ${format}`);
    }
  }
  return [...drawn].sort((a, b) => a - b);
};
