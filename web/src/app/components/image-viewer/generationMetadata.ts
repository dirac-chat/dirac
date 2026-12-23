/* eslint-disable no-bitwise, no-continue, no-await-in-loop, no-restricted-syntax, no-nested-ternary */
export type GenerationMetadataSource =
  | 'A1111/Forge'
  | 'NovelAI'
  | 'InvokeAI'
  | 'Midjourney'
  | 'ComfyUI'
  | 'ComfyUI (A1111 params)';

export type GenerationMetadataRow = {
  key: string;
  label: string;
  value: string;
};

export type GenerationMetadataSummary = {
  source: GenerationMetadataSource;
  rows: GenerationMetadataRow[];
};

type ExifTagMap = {
  userComment?: string;
  imageDescription?: string;
  make?: string;
  software?: string;
};

/**
 * The most text read from one picture, in bytes once unpacked: several times
 * what a large workflow takes. What goes beyond it is left out.
 */
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const toAscii = (bytes: Uint8Array): string => String.fromCharCode(...Array.from(bytes));

const decodeUtf8 = (bytes: Uint8Array): string => {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return toAscii(bytes);
  }
};

const cleanText = (value: string): string =>
  value
    .replace(/\0+/g, '')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .trim();

const normalizeMetadataText = (value: string): string => {
  const cleaned = cleanText(value);
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
};

const escapeControlCharsInJsonString = (value: string): string => {
  let result = '';
  let inString = false;
  let escapeNext = false;

  for (let idx = 0; idx < value.length; idx += 1) {
    const char = value[idx];
    const code = char.charCodeAt(0);

    if (escapeNext) {
      result += char;
      escapeNext = false;
      continue;
    }

    if (inString) {
      if (char === '\\') {
        result += char;
        escapeNext = true;
        continue;
      }
      if (char === '"') {
        result += char;
        inString = false;
        continue;
      }
      if (code < 32 || code === 127) {
        if (code === 9) result += '\\t';
        else if (code === 10) result += '\\n';
        else if (code === 13) result += '\\r';
        else result += `\\u${code.toString(16).padStart(4, '0')}`;
        continue;
      }
      result += char;
      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }

    result += char;
  }

  return result;
};

/** How long a JSON text without blanks is with a line for each value, two blanks a level. */
const prettyLength = (json: string): number => {
  let { length } = json;
  let depth = 0;
  for (let at = 0; at < json.length; at += 1) {
    const char = json[at];
    if (char === '"') {
      at += 1;
      while (at < json.length && json[at] !== '"') at += json[at] === '\\' ? 2 : 1;
    } else if (char === '{' || char === '[') {
      depth += 1;
      length += 1 + 2 * depth;
    } else if (char === '}' || char === ']') {
      depth -= 1;
      length += 1 + 2 * depth;
    } else if (char === ',') length += 1 + 2 * depth;
  }
  return length;
};

/** JSON a person can read, unless its blanks would be most of a very long text. */
const toPrettyJson = (value: unknown): string => {
  if (typeof value === 'string') return value;
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return 'This is nested too deep to be shown.';
  }
  const length = prettyLength(json);
  return length > Math.max(64 * 1024, 8 * json.length) ? json : JSON.stringify(value, null, 2);
};

/** A picture has a few dozen details; what goes beyond these is kept in one. */
const MOST_ROWS = 300;
const withFewRows = (summary: GenerationMetadataSummary | null) => {
  if (!summary || summary.rows.length <= MOST_ROWS) return summary;
  const more = summary.rows.slice(MOST_ROWS).map(({ label, value }) => `${label}: ${value}`);
  const rows = summary.rows.slice(0, MOST_ROWS);
  return { ...summary, rows: [...rows, { key: 'more', label: 'More', value: more.join('\n') }] };
};

const getMapValues = (map: Map<string, string[]>, key: string): string[] => map.get(key) ?? [];

const firstNonEmpty = (...values: Array<string | undefined>): string | undefined =>
  values.find((value) => typeof value === 'string' && cleanText(value).length > 0);

const hasPngSignature = (bytes: Uint8Array): boolean =>
  PNG_SIGNATURE.every((sigByte, idx) => bytes[idx] === sigByte);

const isJpeg = (bytes: Uint8Array): boolean =>
  bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8;

const isWebp = (bytes: Uint8Array): boolean =>
  bytes.length > 12 &&
  toAscii(bytes.subarray(0, 4)) === 'RIFF' &&
  toAscii(bytes.subarray(8, 12)) === 'WEBP';

const extractFirstJsonString = (value: string): string | undefined => {
  const source = normalizeMetadataText(value);
  if (!source) return undefined;

  const jsonStart = source.search(/[[{]/);
  if (jsonStart === -1) return undefined;

  const startChar = source[jsonStart];
  const endChar = startChar === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaping = false;

  for (let idx = jsonStart; idx < source.length; idx += 1) {
    const char = source[idx];
    if (inString) {
      if (escaping) {
        escaping = false;
      } else if (char === '\\') {
        escaping = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === startChar) depth += 1;
    if (char === endChar) depth -= 1;
    if (depth === 0) return source.slice(jsonStart, idx + 1);
  }

  return undefined;
};

const safeJsonParse = (value: string): unknown | null => {
  const normalized = normalizeMetadataText(value);
  const target = extractFirstJsonString(normalized) ?? normalized;
  if (!(target.startsWith('{') || target.startsWith('['))) return null;

  const sanitized = escapeControlCharsInJsonString(
    target
      .split('\0')
      .join('')
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/\bNaN\b/g, 'null')
      .replace(/,\s*([}\]])/g, '$1')
  );

  try {
    return JSON.parse(sanitized);
  } catch {
    try {
      return JSON.parse(sanitized.replace(/'/g, '"'));
    } catch {
      return null;
    }
  }
};

const readUInt32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]) >>>
  0;

const readUInt32LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) >>>
  0;

class TextTooLongError extends Error {}

/** `stream` as text, if that is at most `limit` bytes. */
const readTextWithin = async (
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > limit) {
      reader.cancel().catch(() => undefined);
      throw new TextTooLongError();
    }
    text += decoder.decode(value, { stream: true });
  }
};

/** Rejects with {@link TextTooLongError} when it unpacks to more than `limit` bytes. */
const inflateZlib = async (compressed: Uint8Array, limit: number): Promise<string | undefined> => {
  if (compressed.length === 0) return '';
  const maybeDecompressionStream = (globalThis as { DecompressionStream?: unknown })
    .DecompressionStream;
  if (typeof maybeDecompressionStream !== 'function') return undefined;

  try {
    const decompressor = new (
      maybeDecompressionStream as new (format: string) => TransformStream<Uint8Array, Uint8Array>
    )('deflate');
    // Ensure Blob receives an ArrayBuffer-backed view, not ArrayBufferLike/SharedArrayBuffer.
    const blobInput = new Uint8Array(compressed.byteLength);
    blobInput.set(compressed);
    const stream = new Blob([blobInput]).stream().pipeThrough(decompressor);
    return await readTextWithin(stream, limit);
  } catch (error) {
    if (error instanceof TextTooLongError) throw error;
    return undefined;
  }
};

const parseZTextChunk = async (
  data: Uint8Array,
  limit: number
): Promise<{ keyword: string; text: string } | null> => {
  const nul = data.indexOf(0);
  if (nul <= 0 || nul + 2 > data.length) return null;

  const keyword = cleanText(decodeUtf8(data.subarray(0, nul))).toLowerCase();
  const compressed = data.subarray(nul + 2);
  const inflated = await inflateZlib(compressed, limit);
  const text = normalizeMetadataText(inflated ?? decodeUtf8(compressed));
  if (!keyword || !text) return null;
  return { keyword, text };
};

const parseITextChunk = async (
  data: Uint8Array,
  limit: number
): Promise<{ keyword: string; text: string } | null> => {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd <= 0 || keywordEnd + 3 > data.length) return null;

  const keyword = cleanText(decodeUtf8(data.subarray(0, keywordEnd))).toLowerCase();
  const compressionFlag = data[keywordEnd + 1];
  let cursor = keywordEnd + 3;

  const languageTagEnd = data.indexOf(0, cursor);
  if (languageTagEnd === -1) return null;
  cursor = languageTagEnd + 1;

  const translatedKeywordEnd = data.indexOf(0, cursor);
  if (translatedKeywordEnd === -1) return null;
  cursor = translatedKeywordEnd + 1;

  const textBytes = data.subarray(cursor);
  const inflated = compressionFlag === 1 ? await inflateZlib(textBytes, limit) : undefined;
  const text = normalizeMetadataText(inflated ?? decodeUtf8(textBytes));
  if (!keyword || !text) return null;

  return { keyword, text };
};

const parsePngKeywordChunks = async (
  bytes: Uint8Array
): Promise<{ keywordValues: Map<string, string[]>; exifChunk?: Uint8Array }> => {
  const keywordValues = new Map<string, string[]>();
  let exifChunk: Uint8Array | undefined;
  let offset = 8;
  let textLeft = MAX_TEXT_BYTES;
  const add = ({ keyword, text }: { keyword: string; text: string }) => {
    textLeft -= text.length;
    const values = keywordValues.get(keyword);
    if (values) values.push(text);
    else keywordValues.set(keyword, [text]);
  };
  const addUnpacked = async (parse: typeof parseZTextChunk, data: Uint8Array) => {
    try {
      const parsed = await parse(data, textLeft);
      if (parsed) add(parsed);
    } catch (error) {
      if (!(error instanceof TextTooLongError)) throw error;
      textLeft = 0;
    }
  };

  while (offset + 12 <= bytes.length) {
    const length = readUInt32BE(bytes, offset);
    const chunkType = toAscii(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    const data = bytes.subarray(dataStart, dataEnd);

    if (chunkType === 'eXIf') {
      exifChunk = data;
    } else if (length > textLeft) {
      // Packed or not, a text is at least about as long as what holds it.
      if (chunkType === 'tEXt' || chunkType === 'zTXt' || chunkType === 'iTXt') textLeft = 0;
    } else if (chunkType === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = cleanText(decodeUtf8(data.subarray(0, nul))).toLowerCase();
        const text = normalizeMetadataText(decodeUtf8(data.subarray(nul + 1)));
        if (keyword && text) add({ keyword, text });
      }
    } else if (chunkType === 'zTXt') {
      await addUnpacked(parseZTextChunk, data);
    } else if (chunkType === 'iTXt') {
      await addUnpacked(parseITextChunk, data);
    }

    offset = dataEnd + 4;
  }

  return { keywordValues, exifChunk };
};

const decodeExifUserComment = (bytes: Uint8Array): string => {
  if (bytes.length === 0) return '';
  const prefix = toAscii(bytes.subarray(0, Math.min(8, bytes.length)));
  if (prefix.startsWith('ASCII')) {
    return cleanText(toAscii(bytes.subarray(8)));
  }
  if (prefix.startsWith('UNICODE')) {
    let text = '';
    for (let idx = 8; idx + 1 < bytes.length; idx += 2) {
      const codePoint = (bytes[idx] << 8) | bytes[idx + 1];
      if (codePoint === 0) continue;
      text += String.fromCharCode(codePoint);
    }
    return cleanText(text);
  }
  return normalizeMetadataText(decodeUtf8(bytes));
};

/** Description, maker, software, the address of the Exif directory, user comment. */
const READ_EXIF_TAGS = new Set([0x010e, 0x010f, 0x0131, 0x8769, 0x9286]);

const parseTiffExif = (bytes: Uint8Array): ExifTagMap => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tagMap: ExifTagMap = {};
  if (view.byteLength < 8) return tagMap;

  const endianMarker = view.getUint16(0, false);
  const littleEndian = endianMarker === 0x4949;
  if (!littleEndian && endianMarker !== 0x4d4d) return tagMap;

  const getUint16 = (offset: number): number => view.getUint16(offset, littleEndian);
  const getUint32 = (offset: number): number => view.getUint32(offset, littleEndian);
  const toByteSlice = (offset: number, size: number): Uint8Array =>
    bytes.subarray(offset, Math.min(offset + size, bytes.length));

  const readAscii = (offset: number, count: number): string =>
    normalizeMetadataText(decodeUtf8(toByteSlice(offset, Math.max(count - 1, 0))));

  const readTagValue = (
    type: number,
    count: number,
    valueOffset: number,
    entryOffset: number
  ): unknown => {
    const inlineValueOffset = entryOffset + 8;
    const valueByteCount =
      type === 2 || type === 7 ? count : type === 3 ? count * 2 : type === 4 ? count * 4 : 0;
    const actualOffset = valueByteCount > 4 ? valueOffset : inlineValueOffset;
    if (actualOffset < 0 || actualOffset >= bytes.length) return undefined;

    if (type === 2) return readAscii(actualOffset, count);
    if (type === 7) return decodeExifUserComment(toByteSlice(actualOffset, count));
    if (type === 3) return count === 1 ? getUint16(actualOffset) : undefined;
    if (type === 4) return count === 1 ? getUint32(actualOffset) : undefined;

    return undefined;
  };

  const readIfd = (offset: number): Record<number, unknown> => {
    const entries: Record<number, unknown> = {};
    if (offset + 2 > view.byteLength) return entries;

    const entryCount = getUint16(offset);
    for (let idx = 0; idx < entryCount; idx += 1) {
      const entryOffset = offset + 2 + idx * 12;
      if (entryOffset + 12 > view.byteLength) break;

      const tag = getUint16(entryOffset);
      // Each tag stands in a directory once; only the first is read.
      if (!READ_EXIF_TAGS.has(tag) || tag in entries) continue;
      const type = getUint16(entryOffset + 2);
      const count = getUint32(entryOffset + 4);
      const valueOffset = getUint32(entryOffset + 8);
      entries[tag] = readTagValue(type, count, valueOffset, entryOffset);
    }
    return entries;
  };

  const firstIfdOffset = getUint32(4);
  const rootTags = readIfd(firstIfdOffset);
  const exifIfdOffset = rootTags[0x8769];
  const exifTags =
    typeof exifIfdOffset === 'number' && exifIfdOffset > 0 ? readIfd(exifIfdOffset) : {};

  const userComment = firstNonEmpty(
    typeof exifTags[0x9286] === 'string' ? (exifTags[0x9286] as string) : undefined,
    typeof rootTags[0x9286] === 'string' ? (rootTags[0x9286] as string) : undefined
  );
  const imageDescription = firstNonEmpty(
    typeof rootTags[0x010e] === 'string' ? (rootTags[0x010e] as string) : undefined
  );
  const make = firstNonEmpty(
    typeof rootTags[0x010f] === 'string' ? (rootTags[0x010f] as string) : undefined
  );
  const software = firstNonEmpty(
    typeof rootTags[0x0131] === 'string' ? (rootTags[0x0131] as string) : undefined
  );

  if (userComment) tagMap.userComment = userComment;
  if (imageDescription) tagMap.imageDescription = imageDescription;
  if (make) tagMap.make = make;
  if (software) tagMap.software = software;

  return tagMap;
};

const extractJpegExif = (bytes: Uint8Array): ExifTagMap | null => {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }

    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (offset + 4 > bytes.length) break;

    const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (segmentLength < 2 || offset + 2 + segmentLength > bytes.length) break;

    if (
      marker === 0xe1 &&
      offset + 10 <= bytes.length &&
      toAscii(bytes.subarray(offset + 4, offset + 10)) === 'Exif\0\0'
    ) {
      const exifData = bytes.subarray(offset + 10, offset + 2 + segmentLength);
      return parseTiffExif(exifData);
    }

    offset += 2 + segmentLength;
  }
  return null;
};

const extractWebpExif = (bytes: Uint8Array): ExifTagMap | null => {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkType = toAscii(bytes.subarray(offset, offset + 4));
    const chunkSize = readUInt32LE(bytes, offset + 4);
    const chunkDataStart = offset + 8;
    const chunkDataEnd = chunkDataStart + chunkSize;
    if (chunkDataEnd > bytes.length) break;

    if (chunkType === 'EXIF') {
      return parseTiffExif(bytes.subarray(chunkDataStart, chunkDataEnd));
    }

    offset = chunkDataEnd + (chunkSize % 2 === 1 ? 1 : 0);
  }
  return null;
};

type A1111ParameterField = {
  key: string;
  label: string;
  value: string;
};

const stripA1111Template = (value: string): string =>
  value.replace(/\bTemplate:\s*"[^"]*"/gi, '').trim();

const splitA1111PromptInfo = (value: string): string[] => {
  const items: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inDoubleQuote = false;
  let escaping = false;

  for (let idx = 0; idx < value.length; idx += 1) {
    const char = value[idx];

    if (inDoubleQuote) {
      current += char;
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === '\\') {
        escaping = true;
        continue;
      }
      if (char === '"') inDoubleQuote = false;
      continue;
    }

    if (char === '"') {
      inDoubleQuote = true;
      current += char;
      continue;
    }
    if (char === '(') parenDepth += 1;
    if (char === ')' && parenDepth > 0) parenDepth -= 1;
    if (char === '[') bracketDepth += 1;
    if (char === ']' && bracketDepth > 0) bracketDepth -= 1;
    if (char === '{') braceDepth += 1;
    if (char === '}' && braceDepth > 0) braceDepth -= 1;

    if (char === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) items.push(trimmed);
      current = '';
      if (value[idx + 1] === ' ') idx += 1;
      continue;
    }

    current += char;
  }

  const tail = current.trim();
  if (tail.length > 0) items.push(tail);
  return items;
};

const normalizeA1111FieldKey = (label: string, index: number): string => {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'parameter'}-${index}`;
};

const parseA1111ParameterFields = (value: string): A1111ParameterField[] => {
  const items = splitA1111PromptInfo(value);
  return items.map((item, index) => {
    const colonIndex = item.indexOf(':');
    if (colonIndex === -1) {
      return {
        key: normalizeA1111FieldKey('parameters', index),
        label: index === 0 ? 'Parameters' : 'Info',
        value: item,
      };
    }

    const label = item.slice(0, colonIndex).trim() || `Field ${index + 1}`;
    const rawValue = item.slice(colonIndex + 1).trim();
    const parsedJson = index < MOST_ROWS ? safeJsonParse(rawValue) : undefined;
    const formattedValue =
      parsedJson && typeof parsedJson === 'object' ? toPrettyJson(parsedJson) : rawValue;
    return {
      key: normalizeA1111FieldKey(label, index),
      label,
      value: formattedValue,
    };
  });
};

const parseA1111Parameters = (
  source: string
): {
  positivePrompt?: string;
  negativePrompt?: string;
  parameterFields: A1111ParameterField[];
  parametersRaw?: string;
} => {
  let normalized = normalizeMetadataText(source);
  if (!normalized) return { parameterFields: [] };
  normalized = stripA1111Template(normalized);
  if (normalized.startsWith('UNICODE')) {
    normalized = normalized.slice('UNICODE'.length).trim();
  }
  if (!normalized) return { parameterFields: [] };

  const negativeMatch = normalized.search(/\bnegative\s+prompt\s*:/i);
  const stepsMatch = normalized.search(/\bsteps\s*:/i);

  let positivePrompt = normalized;
  let negativePrompt: string | undefined;
  let parametersRaw: string | undefined;
  let parameterFields: A1111ParameterField[] = [];

  if (negativeMatch !== -1) {
    positivePrompt = normalized.slice(0, negativeMatch).trim();
    const colonIndex = normalized.indexOf(':', negativeMatch);
    const negativeEnd = stepsMatch > negativeMatch ? stepsMatch : normalized.length;
    if (colonIndex !== -1 && colonIndex + 1 <= negativeEnd) {
      negativePrompt = normalized.slice(colonIndex + 1, negativeEnd).trim();
    }
  } else if (stepsMatch !== -1) {
    positivePrompt = normalized.slice(0, stepsMatch).trim();
  }

  if (stepsMatch !== -1) {
    parametersRaw = normalized.slice(stepsMatch).trim();
    if (parametersRaw) {
      parameterFields = parseA1111ParameterFields(parametersRaw);
    }
  }

  return {
    positivePrompt: positivePrompt || undefined,
    negativePrompt: negativePrompt || undefined,
    parameterFields,
    parametersRaw: parametersRaw || undefined,
  };
};

const looksLikeComfyPromptGraph = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).some((node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    return typeof (node as Record<string, unknown>).class_type === 'string';
  });
};

const asRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
};

const asString = (value: unknown): string | undefined => {
  if (typeof value === 'string') return normalizeMetadataText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
};

const unescapePromptText = (value: string): string =>
  value
    .replace(/\\\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\\\/g, '\\');

const isLikelyPromptNoise = (value: string): boolean => {
  if (!value) return true;
  if (/^[0-9]+(?:[.,][0-9]+)?$/.test(value)) return true;
  if (/^[0-9+\-*/().,:]+$/.test(value)) return true;
  if (!value.includes(' ') && /^[a-z0-9]+([+\-*/][a-z0-9]+)+$/i.test(value)) return true;
  return false;
};

const normalizePromptCandidate = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const normalized = normalizeMetadataText(unescapePromptText(value)).trim();
  if (!normalized) return undefined;
  if (isLikelyPromptNoise(normalized)) return undefined;
  return normalized;
};

const addUniqueText = (bucket: Set<string>, value: string | undefined) => {
  const normalized = normalizePromptCandidate(value);
  if (!normalized) return;
  bucket.add(normalized);
};

const setToText = (bucket: Set<string>): string | undefined => {
  const values: string[] = [];
  bucket.forEach((value) => values.push(value));
  if (values.length === 0) return undefined;
  return values.join('\n\n');
};

const COMFY_NEGATIVE_KEYWORDS = /bad quality|worst quality|low quality|bad anatomy|lowres|censored|watermark|jpeg artifacts/i;
const COMFY_POSITIVE_KEYWORDS = /masterpiece|absurdres|best quality|very aesthetic|1girl|2girls|3girls/i;
const normalizePromptKey = (key: string): string => key.trim().toLowerCase().replace(/[\s:_-]+/g, '');
const COMFY_POSITIVE_KEYS = new Set([
  'prompt',
  'positive',
  'clipl',
  't5xxl',
  'wildcardtext',
  'populatedtext',
]);
const COMFY_NEGATIVE_KEYS = new Set(['negative', 'negativeprompt', 'uc']);

const getComfyNodeValues = (
  graph: Record<string, unknown>,
  classTypeRegex: RegExp,
  fields: string[],
  excludeNegative: boolean
): string[] => {
  const out: string[] = [];
  Object.values(graph).forEach((node) => {
    const nodeObj = asRecord(node);
    if (!nodeObj) return;
    const classType = typeof nodeObj.class_type === 'string' ? nodeObj.class_type.toLowerCase() : '';
    if (!classTypeRegex.test(classType)) return;
    const inputs = asRecord(nodeObj.inputs);
    if (!inputs) return;

    fields.forEach((field) => {
      const raw = inputs[field];
      if (typeof raw !== 'string' && typeof raw !== 'number') return;
      const value = String(raw);
      const normalized = value.replace(/_/g, ' ');
      if (excludeNegative && COMFY_NEGATIVE_KEYWORDS.test(normalized)) return;
      if (!excludeNegative) {
        if (!COMFY_NEGATIVE_KEYWORDS.test(normalized)) return;
        if (COMFY_POSITIVE_KEYWORDS.test(normalized)) return;
      }
      out.push(value);
    });
  });
  return out;
};

const getFirstComfyNodeValue = (
  graph: Record<string, unknown>,
  classTypeRegex: RegExp,
  fields: string[]
): string | undefined => {
  const values = getComfyNodeValues(graph, classTypeRegex, fields, true);
  return values[0];
};

type ComfyExtractResult = {
  prompt: string;
  negative: string;
  extra: string;
};

const extractComfyUIMetadataReference = (
  parsed: Record<string, unknown>
): ComfyExtractResult | null => {
  try {
    const generationData = parsed.generation_data;
    if (typeof generationData === 'string') {
      const end = generationData.lastIndexOf('}') + 1;
      const parsedGeneration = end > 0 ? safeJsonParse(generationData.slice(0, end)) : null;
      const md = asRecord(parsedGeneration);
      if (md) {
        const prompt = asString(md.prompt) ?? '';
        const negative = asString(md.negativePrompt) ?? asString(md.negative) ?? '';
        const extra: string[] = [];
        if (md.steps !== undefined) extra.push(`Steps: ${md.steps}`);
        if (asString(md.samplerName)) extra.push(`Sampler: ${md.samplerName}`);
        if (md.cfgScale !== undefined) extra.push(`CFG scale: ${md.cfgScale}`);
        if (md.seed !== undefined) extra.push(`Seed: ${md.seed}`);
        if (md.width !== undefined && md.height !== undefined) {
          extra.push(`Size: ${md.width}x${md.height}`);
        }
        const baseModel = asRecord(md.baseModel);
        if (baseModel) {
          if (baseModel.hash !== undefined) extra.push(`Model hash: ${baseModel.hash}`);
          if (baseModel.modelFileName !== undefined) extra.push(`Model: ${baseModel.modelFileName}`);
        }
        return { prompt, negative, extra: extra.join(', ') };
      }
    }

    const promptGraph = asRecord(parsed.prompt);
    if (promptGraph) {
      const hasClassType = Object.values(promptGraph).some((node) => {
        const nodeObj = asRecord(node);
        return !!nodeObj && typeof nodeObj.class_type === 'string';
      });
      if (hasClassType) {
        const classRegex = /cliptextencode|wildcard|textboxmira|eff\. loader|ttn text/i;
        const positiveArr = getComfyNodeValues(
          promptGraph,
          classRegex,
          ['text', 'positive', 'wildcard_text', 'clip_l', 't5xxl', 'string_a', 'string_b'],
          true
        );
        const negativeArr = getComfyNodeValues(
          promptGraph,
          classRegex,
          ['text', 'negative', 'wildcard_text'],
          false
        );
        const prompt = positiveArr.join('\n');
        const negative = negativeArr.join('\n');
        const extra: string[] = [];
        const steps = getFirstComfyNodeValue(promptGraph, /scheduler|sampler/i, ['steps']);
        const sampler = getFirstComfyNodeValue(promptGraph, /scheduler|sampler/i, ['sampler_name']);
        const cfg = getFirstComfyNodeValue(promptGraph, /guidance|sampler|cliptextencode/i, [
          'guidance',
          'cfg',
        ]);
        const seed = getFirstComfyNodeValue(promptGraph, /randomnoise|sampler|seed/i, [
          'noise_seed',
          'seed',
        ]);
        const width = getFirstComfyNodeValue(promptGraph, /latentimage|loader/i, [
          'width',
          'empty_latent_width',
        ]);
        const height = getFirstComfyNodeValue(promptGraph, /latentimage|loader/i, [
          'height',
          'empty_latent_height',
        ]);
        const model = getFirstComfyNodeValue(promptGraph, /checkpoint|loader/i, [
          'ckpt_name',
          'base_ckpt_name',
          'unet_name',
        ]);
        if (steps !== undefined) extra.push(`Steps: ${steps}`);
        if (sampler) extra.push(`Sampler: ${sampler}`);
        if (cfg !== undefined) extra.push(`CFG scale: ${cfg}`);
        if (seed !== undefined) extra.push(`Seed: ${seed}`);
        if (width !== undefined && height !== undefined) extra.push(`Size: ${width}x${height}`);
        if (model) extra.push(`Model: ${model}`);
        return { prompt, negative, extra: extra.join(', ') };
      }
    }
  } catch {
    return null;
  }
  return null;
};

const normalizeModelLabel = (key: string): string => {
  const normalized = key.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^ckpt_name$|^checkpoint$|^model$|^ckpt$|^modelname$|^model_name$/.test(normalized)) {
    return 'Model';
  }
  if (/^base_ckpt_name$|^base model$/.test(normalized)) return 'Base Model';
  if (/^model_hash$|^ckpt_hash$|^hash$/.test(normalized)) return 'Model Hash';
  if (normalized === 'lora' || normalized === 'lora_name') return 'Lora';
  if (/^lora hashes$|^lorahashes$/.test(normalized.replace(/\s/g, ''))) return 'Lora Hashes';
  if (/^lora[_-]?\d*$/.test(normalized)) {
    const suffix = normalized.replace(/^lora[_-]?/, '');
    return suffix ? `Lora ${suffix}` : 'Lora';
  }
  return key.replace(/_/g, ' ').replace(/^\w/, (first) => first.toUpperCase());
};

const isModelInfoKey = (key: string, value: unknown): boolean => {
  if (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim().length === 0) ||
    (typeof value === 'string' && value.trim().toLowerCase() === 'none')
  ) {
    return false;
  }

  const normalized = key.trim().toLowerCase().replace(/\s+/g, '');
  const spaced = key.trim().toLowerCase();
  if (
    /^lora(wt|weight|weights?|count|modelstrength|strength|clipstrength)/i.test(normalized) ||
    /^lora\s*(wt|weight|count|model\s*strength|strength)/i.test(spaced) ||
    /strength_model|strength_clip|loracount|lorawt/i.test(normalized)
  ) {
    return false;
  }

  const modelKeys = [
    'ckpt',
    'ckpt_name',
    'checkpoint',
    'model',
    'modelname',
    'lora',
    'lora_name',
    'loraname',
    'lorahashes',
    'modelhash',
    'model_hash',
    'ckpt_hash',
    'hash',
    'vae',
    'vae_name',
    'vaename',
    'vae_hash',
    'vaehash',
  ];
  return (
    modelKeys.includes(normalized) ||
    /^model[_]?name$/.test(normalized) ||
    /^vae[_]?name$/.test(normalized) ||
    /^vae[_]?hash$/.test(normalized) ||
    /^lora[_-]name$/i.test(normalized)
  );
};

const walkForModelInfo = (
  value: unknown,
  callback: (label: string, normalizedValue: string) => void
) => {
  if (Array.isArray(value)) {
    value.forEach((item) => walkForModelInfo(item, callback));
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;

  Object.entries(obj).forEach(([key, entry]) => {
    if (
      isModelInfoKey(key, entry) &&
      (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
    ) {
      callback(normalizeModelLabel(key), normalizeMetadataText(String(entry)));
    }
    if (typeof entry === 'object' && entry !== null) {
      walkForModelInfo(entry, callback);
    }
  });
};

const collectExtraMetadataPrompts = (
  value: unknown,
  positive: Set<string>,
  negative: Set<string>
) => {
  if (Array.isArray(value)) {
    value.forEach((item) => collectExtraMetadataPrompts(item, positive, negative));
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;

  Object.entries(obj).forEach(([key, entry]) => {
    if (key === 'extraMetadata') {
      const extra =
        typeof entry === 'string'
          ? asRecord(safeJsonParse(entry))
          : asRecord(entry);
      if (extra) {
        addUniqueText(positive, asString(extra.prompt));
        addUniqueText(negative, asString(extra.negativePrompt));
      }
    }
    if (typeof entry === 'object' && entry !== null) {
      collectExtraMetadataPrompts(entry, positive, negative);
    }
  });
};

const collectTextValuesWithNegatives = (
  value: unknown,
  positive: Set<string>,
  negative: Set<string>
) => {
  if (Array.isArray(value)) {
    value.forEach((item) => collectTextValuesWithNegatives(item, positive, negative));
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;

  const promptKeys = [
    'text',
    'text_l',
    'text_a',
    'text_b',
    'negative',
    'positive',
    'result',
    'tags',
    'string',
    'string_field',
    'string_a',
    'string_b',
    'prompt',
    'populated_text',
    'value',
  ];

  Object.entries(obj).forEach(([key, entry]) => {
    if (typeof entry === 'string') {
      const normalizedKey = key.trim().replace(/:$/, '').toLowerCase();
      if (
        normalizedKey === 'value' ||
        normalizedKey === 'string_a' ||
        normalizedKey === 'string_b'
      ) {
        addUniqueText(positive, entry);
      } else if (promptKeys.includes(normalizedKey)) {
        const normalizedValue = normalizeMetadataText(entry);
        if (COMFY_POSITIVE_KEYWORDS.test(normalizedValue)) {
          addUniqueText(positive, normalizedValue);
        } else if (COMFY_NEGATIVE_KEYWORDS.test(normalizedValue)) {
          addUniqueText(negative, normalizedValue);
        }
      }
    } else if (typeof entry === 'object' && entry !== null) {
      collectTextValuesWithNegatives(entry, positive, negative);
    }
  });
};

const collectPromptFieldsByKey = (
  value: unknown,
  positive: Set<string>,
  negative: Set<string>
) => {
  if (Array.isArray(value)) {
    value.forEach((item) => collectPromptFieldsByKey(item, positive, negative));
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;

  Object.entries(obj).forEach(([key, entry]) => {
    if (typeof entry === 'string') {
      const normalizedKey = normalizePromptKey(key.replace(/:$/, ''));
      if (COMFY_NEGATIVE_KEYS.has(normalizedKey)) {
        addUniqueText(negative, entry);
      } else if (COMFY_POSITIVE_KEYS.has(normalizedKey)) {
        addUniqueText(positive, entry);
      }
    } else if (typeof entry === 'object' && entry !== null) {
      collectPromptFieldsByKey(entry, positive, negative);
    }
  });
};

const decodeJsonStringValue = (value: string): string => {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return value
      .replace(/\\\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
};

const extractRawJsonPromptFields = (raw: string): Array<{ key: string; value: string }> => {
  const matches: Array<{ key: string; value: string }> = [];
  const regex = /"([A-Za-z0-9_]+)"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let match: RegExpExecArray | null = regex.exec(raw);
  while (match) {
    const key = normalizePromptKey(match[1]);
    if (COMFY_POSITIVE_KEYS.has(key) || COMFY_NEGATIVE_KEYS.has(key)) {
      matches.push({
        key,
        value: decodeJsonStringValue(match[2]),
      });
    }
    match = regex.exec(raw);
  }
  return matches;
};

const parseGenerationDataPayload = (raw: string | undefined): Record<string, unknown> | undefined => {
  if (!raw) return undefined;
  const direct = asRecord(safeJsonParse(raw));
  if (direct) return direct;

  const end = raw.lastIndexOf('}') + 1;
  if (end > 1) {
    return asRecord(safeJsonParse(raw.slice(0, end)));
  }
  return undefined;
};

const isNovelAiObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const software = typeof obj.software === 'string' ? obj.software.toLowerCase() : '';
  return (
    software.includes('novelai') ||
    (Object.prototype.hasOwnProperty.call(obj, 'signed_hash') &&
      Object.prototype.hasOwnProperty.call(obj, 'sampler'))
  );
};

const buildNovelAiRows = (obj: Record<string, unknown>): GenerationMetadataRow[] => {
  const rows: GenerationMetadataRow[] = [];
  const prompt = firstNonEmpty(
    typeof obj.prompt === 'string' ? obj.prompt : undefined,
    typeof obj.description === 'string' ? obj.description : undefined
  );
  const negativePrompt =
    typeof obj.uc === 'string'
      ? obj.uc
      : typeof obj.negative_prompt === 'string'
      ? obj.negative_prompt
      : undefined;
  const sampler = typeof obj.sampler === 'string' ? obj.sampler : undefined;
  const steps =
    typeof obj.steps === 'number' || typeof obj.steps === 'string' ? String(obj.steps) : undefined;
  const seed =
    typeof obj.seed === 'number' || typeof obj.seed === 'string' ? String(obj.seed) : undefined;

  if (prompt) rows.push({ key: 'prompt', label: 'Prompt', value: prompt });
  if (negativePrompt)
    rows.push({ key: 'negativePrompt', label: 'Negative Prompt', value: negativePrompt });
  if (sampler) rows.push({ key: 'sampler', label: 'Sampler', value: sampler });
  if (steps) rows.push({ key: 'steps', label: 'Steps', value: steps });
  if (seed) rows.push({ key: 'seed', label: 'Seed', value: seed });
  rows.push({ key: 'raw', label: 'Raw Metadata', value: toPrettyJson(obj) });

  return rows;
};

const buildComfyRows = (payload: {
  generationDataRaw?: string;
  generationDataParsed?: unknown;
  promptRaw?: string;
  promptParsed?: unknown;
  workflowRaw?: string;
  workflowParsed?: unknown;
}): GenerationMetadataRow[] => {
  const rows: GenerationMetadataRow[] = [];
  const positivePrompts = new Set<string>();
  const negativePrompts = new Set<string>();
  const detailSignatures = new Set<string>();
  const modelSignatures = new Set<string>();
  let detailIndex = 0;
  let modelIndex = 0;

  const pushDetail = (label: string, value: string | undefined) => {
    const normalizedValue = value ? normalizeMetadataText(value) : '';
    if (!normalizedValue) return;
    const signature = `${label}\u0000${normalizedValue}`;
    if (detailSignatures.has(signature)) return;
    detailSignatures.add(signature);
    rows.push({
      key: `detail-${detailIndex}`,
      label,
      value: normalizedValue,
    });
    detailIndex += 1;
  };

  const pushModel = (label: string, value: string | undefined) => {
    const normalizedValue = value ? normalizeMetadataText(value) : '';
    if (!normalizedValue) return;
    const signature = `${label}\u0000${normalizedValue}`;
    if (modelSignatures.has(signature)) return;
    modelSignatures.add(signature);
    rows.push({
      key: `model-${modelIndex}`,
      label,
      value: normalizedValue,
    });
    modelIndex += 1;
  };

  const parsedGenerationData =
    asRecord(payload.generationDataParsed) ?? parseGenerationDataPayload(payload.generationDataRaw);
  const parsedPrompt =
    asRecord(payload.promptParsed) ?? asRecord(safeJsonParse(payload.promptRaw ?? ''));
  const parsedWorkflow =
    asRecord(payload.workflowParsed) ?? asRecord(safeJsonParse(payload.workflowRaw ?? ''));
  const referenceParsed: Record<string, unknown> = {};
  if (typeof payload.generationDataParsed === 'string') {
    referenceParsed.generation_data = payload.generationDataParsed;
  } else if (payload.generationDataRaw) {
    referenceParsed.generation_data = payload.generationDataRaw;
  }
  if (parsedPrompt) {
    referenceParsed.prompt = parsedPrompt;
  } else if (typeof payload.promptParsed === 'string') {
    referenceParsed.prompt = payload.promptParsed;
  }
  const referenceComfy = extractComfyUIMetadataReference(referenceParsed);
  if (referenceComfy) {
    addUniqueText(positivePrompts, referenceComfy.prompt);
    addUniqueText(negativePrompts, referenceComfy.negative);
    if (referenceComfy.extra) {
      referenceComfy.extra.split(',').forEach((segment) => {
        const item = segment.trim();
        if (!item) return;
        const colonIndex = item.indexOf(':');
        if (colonIndex === -1) {
          pushDetail('Parameters', item);
          return;
        }
        const label = item.slice(0, colonIndex).trim();
        const value = item.slice(colonIndex + 1).trim();
        pushDetail(label || 'Parameters', value);
      });
    }
  }

  if (parsedGenerationData) {
    addUniqueText(positivePrompts, asString(parsedGenerationData.prompt));
    addUniqueText(negativePrompts, asString(parsedGenerationData.negativePrompt));
    addUniqueText(negativePrompts, asString(parsedGenerationData.negative_prompt));
    addUniqueText(negativePrompts, asString(parsedGenerationData.negative));

    pushDetail('Steps', asString(parsedGenerationData.steps));
    pushDetail(
      'Sampler',
      asString(parsedGenerationData.samplerName) ?? asString(parsedGenerationData.sampler)
    );
    pushDetail(
      'CFG Scale',
      asString(parsedGenerationData.cfgScale) ??
        asString(parsedGenerationData.cfg) ??
        asString(parsedGenerationData.guidance)
    );
    pushDetail('Seed', asString(parsedGenerationData.seed));
    pushDetail('Scheduler', asString(parsedGenerationData.scheduler));
    pushDetail('Version', asString(parsedGenerationData.version));
    pushDetail('Clip Skip', asString(parsedGenerationData.clipSkip));

    const width = asString(parsedGenerationData.width);
    const height = asString(parsedGenerationData.height);
    if (width && height) pushDetail('Size', `${width}x${height}`);

    const baseModel = asRecord(parsedGenerationData.baseModel);
    if (baseModel) {
      pushModel(
        'Model',
        asString(baseModel.modelFileName) ??
          asString(baseModel.modelName) ??
          asString(baseModel.name)
      );
      pushModel('Model Hash', asString(baseModel.hash));
    }

    walkForModelInfo(parsedGenerationData, pushModel);
  }

  if (parsedPrompt && looksLikeComfyPromptGraph(parsedPrompt)) {
    const classRegex = /cliptextencode|wildcard|textboxmira|eff\. loader|ttn text|prompt|text/i;
    const graphPositives = getComfyNodeValues(
      parsedPrompt,
      classRegex,
      ['text', 'positive', 'prompt', 'wildcard_text', 'clip_l', 't5xxl'],
      true
    );
    const graphNegatives = getComfyNodeValues(
      parsedPrompt,
      classRegex,
      ['text', 'negative', 'negative_prompt', 'wildcard_text', 'uc'],
      false
    );

    graphPositives.forEach((value) => addUniqueText(positivePrompts, value));
    graphNegatives.forEach((value) => addUniqueText(negativePrompts, value));

    pushDetail(
      'Steps',
      getFirstComfyNodeValue(parsedPrompt, /scheduler|sampler/i, ['steps'])
    );
    pushDetail(
      'Sampler',
      getFirstComfyNodeValue(parsedPrompt, /scheduler|sampler/i, ['sampler_name'])
    );
    pushDetail(
      'CFG Scale',
      getFirstComfyNodeValue(parsedPrompt, /guidance|sampler|cliptextencode/i, ['guidance', 'cfg'])
    );
    pushDetail(
      'Seed',
      getFirstComfyNodeValue(parsedPrompt, /randomnoise|sampler|seed/i, ['noise_seed', 'seed'])
    );
    const graphWidth = getFirstComfyNodeValue(parsedPrompt, /latentimage|loader/i, [
      'width',
      'empty_latent_width',
    ]);
    const graphHeight = getFirstComfyNodeValue(parsedPrompt, /latentimage|loader/i, [
      'height',
      'empty_latent_height',
    ]);
    if (graphWidth && graphHeight) pushDetail('Size', `${graphWidth}x${graphHeight}`);
    pushModel(
      'Model',
      getFirstComfyNodeValue(parsedPrompt, /checkpoint|loader/i, [
        'ckpt_name',
        'base_ckpt_name',
        'unet_name',
      ])
    );

    walkForModelInfo(parsedPrompt, pushModel);
  }

  collectExtraMetadataPrompts(
    [parsedGenerationData, parsedPrompt, parsedWorkflow],
    positivePrompts,
    negativePrompts
  );

  collectPromptFieldsByKey(
    [parsedGenerationData, parsedPrompt, parsedWorkflow],
    positivePrompts,
    negativePrompts
  );

  [payload.promptRaw, payload.workflowRaw, payload.generationDataRaw]
    .filter((raw): raw is string => typeof raw === 'string' && raw.length > 0)
    .forEach((raw) => {
      const fields = extractRawJsonPromptFields(raw);
      fields.forEach((field) => {
        if (COMFY_NEGATIVE_KEYS.has(field.key)) {
          addUniqueText(negativePrompts, field.value);
        } else {
          addUniqueText(positivePrompts, field.value);
        }
      });
    });

  collectTextValuesWithNegatives(
    [parsedGenerationData, parsedPrompt, parsedWorkflow],
    positivePrompts,
    negativePrompts
  );

  const positivePrompt = setToText(positivePrompts);
  const negativePrompt = setToText(negativePrompts);
  if (positivePrompt) rows.unshift({ key: 'prompt', label: 'Prompt', value: positivePrompt });
  if (negativePrompt) {
    rows.splice(positivePrompt ? 1 : 0, 0, {
      key: 'negativePrompt',
      label: 'Negative Prompt',
      value: negativePrompt,
    });
  }

  if (parsedWorkflow) {
    walkForModelInfo(parsedWorkflow, pushModel);
  }

  if (payload.promptParsed !== undefined) {
    rows.push({
      key: 'promptGraph',
      label: 'Prompt Graph',
      value: toPrettyJson(payload.promptParsed),
    });
  } else if (payload.promptRaw) {
    rows.push({ key: 'promptGraph', label: 'Prompt Graph', value: payload.promptRaw });
  }

  if (payload.workflowParsed !== undefined) {
    rows.push({ key: 'workflow', label: 'Workflow', value: toPrettyJson(payload.workflowParsed) });
  } else if (payload.workflowRaw) {
    rows.push({ key: 'workflow', label: 'Workflow', value: payload.workflowRaw });
  }

  if (payload.generationDataParsed !== undefined) {
    rows.push({
      key: 'generationData',
      label: 'Generation Data',
      value: toPrettyJson(payload.generationDataParsed),
    });
  } else if (payload.generationDataRaw) {
    rows.push({
      key: 'generationData',
      label: 'Generation Data',
      value: payload.generationDataRaw,
    });
  }

  return rows;
};

const buildInvokeRows = (metadata: unknown, graph: unknown): GenerationMetadataRow[] => {
  const rows: GenerationMetadataRow[] = [];
  const metadataObj =
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : undefined;

  if (metadataObj) {
    const positivePrompt = firstNonEmpty(
      typeof metadataObj.positive_prompt === 'string' ? metadataObj.positive_prompt : undefined,
      typeof metadataObj.prompt === 'string' ? metadataObj.prompt : undefined,
      typeof metadataObj.value === 'string' ? metadataObj.value : undefined
    );
    const negativePrompt = firstNonEmpty(
      typeof metadataObj.negative_prompt === 'string' ? metadataObj.negative_prompt : undefined
    );

    if (positivePrompt) rows.push({ key: 'prompt', label: 'Prompt', value: positivePrompt });
    if (negativePrompt)
      rows.push({ key: 'negativePrompt', label: 'Negative Prompt', value: negativePrompt });
    rows.push({
      key: 'invokeMetadata',
      label: 'InvokeAI Metadata',
      value: toPrettyJson(metadataObj),
    });
  } else if (typeof metadata === 'string' && metadata.trim().length > 0) {
    rows.push({ key: 'invokeMetadata', label: 'InvokeAI Metadata', value: metadata });
  }

  if (graph !== undefined) {
    rows.push({ key: 'invokeGraph', label: 'InvokeAI Graph', value: toPrettyJson(graph) });
  }

  return rows;
};

const buildMidjourneyRows = (description: string): GenerationMetadataRow[] => [
  { key: 'description', label: 'Description', value: normalizeMetadataText(description) },
];

const buildA1111Rows = (value: string): GenerationMetadataRow[] => {
  const rows: GenerationMetadataRow[] = [];
  const parsed = parseA1111Parameters(value);
  if (parsed.positivePrompt)
    rows.push({ key: 'prompt', label: 'Prompt', value: parsed.positivePrompt });
  if (parsed.negativePrompt) {
    rows.push({ key: 'negativePrompt', label: 'Negative Prompt', value: parsed.negativePrompt });
  }
  parsed.parameterFields.forEach((parameter) => {
    rows.push({
      key: parameter.key,
      label: parameter.label,
      value: parameter.value,
    });
  });
  if (parsed.parameterFields.length === 0 && parsed.parametersRaw) {
    rows.push({ key: 'parameters', label: 'Parameters', value: parsed.parametersRaw });
  }
  if (rows.length === 0)
    rows.push({ key: 'raw', label: 'Metadata', value: normalizeMetadataText(value) });
  return rows;
};

const detectFromExifMap = (exifMap: ExifTagMap): GenerationMetadataSummary | null => {
  const candidateStrings = [exifMap.userComment, exifMap.make, exifMap.imageDescription].filter(
    (value): value is string => typeof value === 'string' && normalizeMetadataText(value).length > 0
  );

  let parsedJson: unknown | null = null;
  let parsedRaw: string | undefined;
  for (const candidate of candidateStrings) {
    const parsed = safeJsonParse(candidate);
    if (parsed && typeof parsed === 'object') {
      parsedJson = parsed;
      parsedRaw = candidate;
      break;
    }
  }

  if (
    parsedJson &&
    typeof parsedJson === 'object' &&
    !Array.isArray(parsedJson) &&
    ('invokeai_metadata' in (parsedJson as Record<string, unknown>) ||
      'invokeai_graph' in (parsedJson as Record<string, unknown>))
  ) {
    const invokePayload = parsedJson as Record<string, unknown>;
    const rows = buildInvokeRows(invokePayload.invokeai_metadata, invokePayload.invokeai_graph);
    if (rows.length > 0) return { source: 'InvokeAI', rows };
  }

  if (
    parsedJson &&
    typeof parsedJson === 'object' &&
    !Array.isArray(parsedJson) &&
    ('prompt' in (parsedJson as Record<string, unknown>) ||
      'workflow' in (parsedJson as Record<string, unknown>) ||
      'generation_data' in (parsedJson as Record<string, unknown>) ||
      looksLikeComfyPromptGraph(parsedJson))
  ) {
    const comfyPayload = parsedJson as Record<string, unknown>;
    const rows = buildComfyRows({
      generationDataParsed: comfyPayload.generation_data,
      promptParsed: comfyPayload.prompt,
      workflowParsed: comfyPayload.workflow,
      promptRaw: parsedRaw,
    });
    if (rows.length > 0) return { source: 'ComfyUI', rows };
  }

  if (parsedJson && isNovelAiObject(parsedJson)) {
    return { source: 'NovelAI', rows: buildNovelAiRows(parsedJson) };
  }

  const software = exifMap.software?.toLowerCase();
  if (software?.includes('novelai')) {
    const novelPayload =
      parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown>)
        : ({ software: exifMap.software, prompt: exifMap.userComment } as Record<string, unknown>);
    return { source: 'NovelAI', rows: buildNovelAiRows(novelPayload) };
  }

  const textA1111 = firstNonEmpty(exifMap.userComment, exifMap.make, exifMap.imageDescription);
  if (textA1111 && (/\bnegative\s+prompt\s*:/i.test(textA1111) || /\bsteps\s*:/i.test(textA1111))) {
    return { source: 'A1111/Forge', rows: buildA1111Rows(textA1111) };
  }

  if (exifMap.imageDescription && !safeJsonParse(exifMap.imageDescription)) {
    return { source: 'Midjourney', rows: buildMidjourneyRows(exifMap.imageDescription) };
  }

  return null;
};

const detectFromPng = async (bytes: Uint8Array): Promise<GenerationMetadataSummary | null> => {
  const { keywordValues, exifChunk } = await parsePngKeywordChunks(bytes);
  const parameters = firstNonEmpty(...getMapValues(keywordValues, 'parameters'));
  const comfyPromptRaw = firstNonEmpty(...getMapValues(keywordValues, 'prompt'));
  const comfyWorkflowRaw = firstNonEmpty(...getMapValues(keywordValues, 'workflow'));
  const comfyGenerationRaw = firstNonEmpty(...getMapValues(keywordValues, 'generation_data'));

  const invokeMetadataRaw = firstNonEmpty(...getMapValues(keywordValues, 'invokeai_metadata'));
  const invokeGraphRaw = firstNonEmpty(...getMapValues(keywordValues, 'invokeai_graph'));
  if (invokeMetadataRaw || invokeGraphRaw) {
    const rows = buildInvokeRows(
      invokeMetadataRaw ? safeJsonParse(invokeMetadataRaw) ?? invokeMetadataRaw : undefined,
      invokeGraphRaw ? safeJsonParse(invokeGraphRaw) ?? invokeGraphRaw : undefined
    );
    if (rows.length > 0) return { source: 'InvokeAI', rows };
  }

  // Match reference parser behavior: prefer PNG "parameters" (A1111-style text)
  // before Comfy prompt/workflow graph parsing when both are present.
  if (parameters) {
    const rows = buildA1111Rows(parameters);

    if (comfyWorkflowRaw) {
      const workflowParsed = safeJsonParse(comfyWorkflowRaw);
      if (workflowParsed && typeof workflowParsed === 'object' && !Array.isArray(workflowParsed)) {
        rows.push({ key: 'workflow', label: 'Workflow', value: toPrettyJson(workflowParsed) });
      } else {
        rows.push({ key: 'workflow', label: 'Workflow', value: comfyWorkflowRaw });
      }
      return { source: 'ComfyUI (A1111 params)', rows };
    }

    return { source: 'A1111/Forge', rows };
  }

  if (comfyPromptRaw || comfyWorkflowRaw || comfyGenerationRaw) {
    const rows = buildComfyRows({
      promptRaw: comfyPromptRaw,
      workflowRaw: comfyWorkflowRaw,
      generationDataRaw: comfyGenerationRaw,
      promptParsed: comfyPromptRaw ? safeJsonParse(comfyPromptRaw) ?? undefined : undefined,
      workflowParsed: comfyWorkflowRaw ? safeJsonParse(comfyWorkflowRaw) ?? undefined : undefined,
      generationDataParsed: comfyGenerationRaw
        ? safeJsonParse(comfyGenerationRaw) ?? undefined
        : undefined,
    });
    if (rows.length > 0) return { source: 'ComfyUI', rows };
  }

  const softwareText = firstNonEmpty(...getMapValues(keywordValues, 'software'));
  const commentJsonCandidate = [
    ...getMapValues(keywordValues, 'comment'),
    ...getMapValues(keywordValues, 'description'),
    ...getMapValues(keywordValues, 'source'),
  ]
    .map((value) => safeJsonParse(value))
    .find((value) => value && typeof value === 'object' && !Array.isArray(value));
  if (
    softwareText?.toLowerCase().includes('novelai') ||
    (commentJsonCandidate && isNovelAiObject(commentJsonCandidate))
  ) {
    const novelPayload =
      commentJsonCandidate && isNovelAiObject(commentJsonCandidate)
        ? commentJsonCandidate
        : ({ software: softwareText } as Record<string, unknown>);
    return { source: 'NovelAI', rows: buildNovelAiRows(novelPayload) };
  }

  const descriptionText = firstNonEmpty(...getMapValues(keywordValues, 'description'));
  if (descriptionText && !safeJsonParse(descriptionText)) {
    return { source: 'Midjourney', rows: buildMidjourneyRows(descriptionText) };
  }

  if (exifChunk && exifChunk.length > 0) {
    return detectFromExifMap(parseTiffExif(exifChunk));
  }

  return null;
};

const metadataOf = async (imageBytes: Uint8Array): Promise<GenerationMetadataSummary | null> => {
  if (imageBytes.length < 16) return null;

  if (hasPngSignature(imageBytes)) {
    return detectFromPng(imageBytes);
  }

  if (isJpeg(imageBytes)) {
    const exifMap = extractJpegExif(imageBytes);
    if (!exifMap) return null;
    return detectFromExifMap(exifMap);
  }

  if (isWebp(imageBytes)) {
    const exifMap = extractWebpExif(imageBytes);
    if (!exifMap) return null;
    return detectFromExifMap(exifMap);
  }

  return null;
};

export const extractGenerationMetadata = async (
  imageBytes: Uint8Array
): Promise<GenerationMetadataSummary | null> => withFewRows(await metadataOf(imageBytes));
