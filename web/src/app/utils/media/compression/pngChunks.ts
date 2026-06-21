/* eslint-disable no-bitwise */

// PNG text-chunk identification + verbatim copy. Character-card / AI-generation
// tools embed their payload in a PNG text chunk (tEXt/zTXt/iTXt). We detect
// those by keyword (classifyImage) and, rather than refusing to compress, copy
// the chunks byte-for-byte onto the recompressed PNG so the data survives —
// hence everything here is format-preserving PNG surgery, no re-encode.

const ascii = new TextDecoder('ascii');
const readAscii = (b: Uint8Array, s: number, n: number): string => ascii.decode(b.subarray(s, s + n));
const readUint32BE = (b: Uint8Array, o: number): number =>
  ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

// Keywords whose presence marks a PNG as carrying a character-card / generation
// payload. Ordinary metadata keywords (Software, Creation Time, XMP, ICC,
// Comment, …) are intentionally absent — they must NOT trigger preservation
// handling, or every screenshot/editor export gets special-cased.
export const PNG_PAYLOAD_KEYWORDS = new Set<string>([
  'chara', // SillyTavern / TavernAI character cards
  'ccv3', // character card v3
  'parameters', // Automatic1111 / Stable Diffusion WebUI
  'prompt', // ComfyUI
  'workflow', // ComfyUI
  'comfyui',
  'sd-metadata', // various SD tools
  'dream', // older SD
  'invokeai_metadata',
  'invokeai_graph',
]);

// Human-facing names shown in the dialog for each detected payload keyword.
export const PAYLOAD_KEYWORD_LABEL: Record<string, string> = {
  chara: 'Character Card',
  ccv3: 'Character Card',
  parameters: 'AI image prompt',
  'sd-metadata': 'AI image prompt',
  dream: 'AI image prompt',
  prompt: 'ComfyUI workflow',
  workflow: 'ComfyUI workflow',
  comfyui: 'ComfyUI workflow',
  invokeai_metadata: 'InvokeAI metadata',
  invokeai_graph: 'InvokeAI metadata',
};

// The keyword is the Latin-1 text before the first NUL in the chunk data; it
// leads the payload in every text-chunk variant (tEXt/zTXt/iTXt).
export const readPngKeyword = (bytes: Uint8Array, dataStart: number, length: number): string => {
  const end = Math.min(dataStart + length, bytes.length);
  let i = dataStart;
  while (i < end && bytes[i] !== 0) i += 1;
  return readAscii(bytes, dataStart, i - dataStart).toLowerCase();
};

const isTextChunk = (type: string): boolean =>
  type === 'tEXt' || type === 'zTXt' || type === 'iTXt';

// All distinct payload keywords present in a PNG, in file order.
export const findPngPayloadKeywords = (bytes: Uint8Array): string[] => {
  const found: string[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const type = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    if (isTextChunk(type)) {
      const keyword = readPngKeyword(bytes, dataStart, length);
      if (PNG_PAYLOAD_KEYWORDS.has(keyword) && !found.includes(keyword)) found.push(keyword);
    }
    if (type === 'IEND') break;
    offset = dataStart + length + 4;
  }
  return found;
};

// Verbatim chunk slices (length+type+data+CRC) for every text chunk whose
// keyword is in `keywords`. Copying the original bytes preserves the existing
// CRC, so no recomputation is needed.
export const extractPngChunksByKeyword = (
  bytes: Uint8Array,
  keywords: Set<string>
): Uint8Array[] => {
  const chunks: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const type = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const chunkEnd = dataStart + length + 4;
    if (chunkEnd > bytes.length) break;
    if (isTextChunk(type) && keywords.has(readPngKeyword(bytes, dataStart, length))) {
      chunks.push(bytes.slice(offset, chunkEnd));
    }
    if (type === 'IEND') break;
    offset = chunkEnd;
  }
  return chunks;
};

// Insert chunks immediately before the IEND chunk. Returns the input unchanged
// if no IEND is found (malformed) or there is nothing to insert.
export const splicePngChunksBeforeIend = (
  pngBytes: Uint8Array,
  chunks: Uint8Array[]
): Uint8Array => {
  if (chunks.length === 0) return pngBytes;
  let offset = 8;
  let iendStart = -1;
  while (offset + 8 <= pngBytes.length) {
    const length = readUint32BE(pngBytes, offset);
    const type = readAscii(pngBytes, offset + 4, 4);
    if (type === 'IEND') {
      iendStart = offset;
      break;
    }
    offset = offset + 8 + length + 4;
  }
  if (iendStart < 0) return pngBytes;

  const before = pngBytes.subarray(0, iendStart);
  const iend = pngBytes.subarray(iendStart);
  const inserted = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(before.length + inserted + iend.length);
  let pos = 0;
  out.set(before, pos);
  pos += before.length;
  chunks.forEach((c) => {
    out.set(c, pos);
    pos += c.length;
  });
  out.set(iend, pos);
  return out;
};
