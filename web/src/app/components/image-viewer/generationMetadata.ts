/* eslint-disable no-bitwise, no-continue, no-await-in-loop, no-restricted-syntax, no-nested-ternary */
export type GenerationMetadataSource =
  | 'A1111/Forge'
  | 'NovelAI'
  | 'InvokeAI'
  | 'Midjourney'
  | 'ComfyUI';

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

const toPrettyJson = (value: unknown): string => {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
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

  const sanitized = target
    .split('\0')
    .join('')
    .replace(/\bNaN\b/g, 'null')
    .replace(/,\s*([}\]])/g, '$1');

  try {
    return JSON.parse(sanitized);
  } catch {
    return null;
  }
};

const readUInt32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]) >>>
  0;

const readUInt32LE = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);

const inflateZlib = async (compressed: Uint8Array): Promise<string | undefined> => {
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
    const inflatedArrayBuffer = await new Response(stream).arrayBuffer();
    return decodeUtf8(new Uint8Array(inflatedArrayBuffer));
  } catch {
    return undefined;
  }
};

const parseZTextChunk = async (
  data: Uint8Array
): Promise<{ keyword: string; text: string } | null> => {
  const nul = data.indexOf(0);
  if (nul <= 0 || nul + 2 > data.length) return null;

  const keyword = cleanText(decodeUtf8(data.subarray(0, nul))).toLowerCase();
  const compressed = data.subarray(nul + 2);
  const inflated = await inflateZlib(compressed);
  const text = normalizeMetadataText(inflated ?? decodeUtf8(compressed));
  if (!keyword || !text) return null;
  return { keyword, text };
};

const parseITextChunk = async (
  data: Uint8Array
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
  const inflated = compressionFlag === 1 ? await inflateZlib(textBytes) : undefined;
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

  while (offset + 12 <= bytes.length) {
    const length = readUInt32BE(bytes, offset);
    const chunkType = toAscii(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    const data = bytes.subarray(dataStart, dataEnd);

    if (chunkType === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = cleanText(decodeUtf8(data.subarray(0, nul))).toLowerCase();
        const text = normalizeMetadataText(decodeUtf8(data.subarray(nul + 1)));
        if (keyword && text) {
          keywordValues.set(keyword, [...(keywordValues.get(keyword) ?? []), text]);
        }
      }
    } else if (chunkType === 'zTXt') {
      const parsed = await parseZTextChunk(data);
      if (parsed) {
        keywordValues.set(parsed.keyword, [
          ...(keywordValues.get(parsed.keyword) ?? []),
          parsed.text,
        ]);
      }
    } else if (chunkType === 'iTXt') {
      const parsed = await parseITextChunk(data);
      if (parsed) {
        keywordValues.set(parsed.keyword, [
          ...(keywordValues.get(parsed.keyword) ?? []),
          parsed.text,
        ]);
      }
    } else if (chunkType === 'eXIf') {
      exifChunk = data;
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
    const parsedJson = safeJsonParse(rawValue);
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

const collectPromptStrings = (value: unknown): { positive: string[]; negative: string[] } => {
  const positive = new Set<string>();
  const negative = new Set<string>();

  const visit = (node: unknown, keyPath: string[] = []) => {
    if (Array.isArray(node)) {
      node.forEach((item) => visit(item, keyPath));
      return;
    }
    if (node && typeof node === 'object') {
      Object.entries(node as Record<string, unknown>).forEach(([key, val]) =>
        visit(val, [...keyPath, key])
      );
      return;
    }
    if (typeof node !== 'string') return;

    const cleaned = normalizeMetadataText(node);
    if (!cleaned) return;
    const lastKey = keyPath[keyPath.length - 1]?.toLowerCase() ?? '';
    const isNegativeKey = ['negative', 'negative_prompt', 'uc'].includes(lastKey);
    const isPositiveKey = [
      'text',
      'prompt',
      'positive',
      'clip_l',
      't5xxl',
      'string',
      'string_a',
      'string_b',
      'value',
    ].includes(lastKey);

    if (isNegativeKey) {
      negative.add(cleaned);
    } else if (isPositiveKey) {
      positive.add(cleaned);
    }
  };

  const setToArray = (items: Set<string>): string[] => {
    const values: string[] = [];
    items.forEach((item) => values.push(item));
    return values;
  };

  visit(value);
  return { positive: setToArray(positive), negative: setToArray(negative) };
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
  const promptSources = [
    payload.generationDataParsed,
    payload.promptParsed,
    payload.promptRaw,
  ].filter((value) => value !== undefined);

  const promptValues = collectPromptStrings(promptSources);
  const positivePrompt = firstNonEmpty(promptValues.positive.join('\n\n'));
  const negativePrompt = firstNonEmpty(promptValues.negative.join('\n\n'));

  if (positivePrompt) rows.push({ key: 'prompt', label: 'Prompt', value: positivePrompt });
  if (negativePrompt)
    rows.push({ key: 'negativePrompt', label: 'Negative Prompt', value: negativePrompt });

  const parsedGenerationData =
    payload.generationDataParsed && typeof payload.generationDataParsed === 'object'
      ? (payload.generationDataParsed as Record<string, unknown>)
      : undefined;
  if (parsedGenerationData) {
    const details: string[] = [];
    if (parsedGenerationData.steps !== undefined)
      details.push(`Steps: ${parsedGenerationData.steps}`);
    if (parsedGenerationData.samplerName !== undefined) {
      details.push(`Sampler: ${parsedGenerationData.samplerName}`);
    }
    if (parsedGenerationData.cfgScale !== undefined)
      details.push(`CFG Scale: ${parsedGenerationData.cfgScale}`);
    if (parsedGenerationData.seed !== undefined) details.push(`Seed: ${parsedGenerationData.seed}`);
    if (parsedGenerationData.width !== undefined && parsedGenerationData.height !== undefined) {
      details.push(`Size: ${parsedGenerationData.width}x${parsedGenerationData.height}`);
    }
    if (details.length > 0) {
      rows.push({ key: 'details', label: 'Parameters', value: details.join(', ') });
    }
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
  const invokeMetadataRaw = firstNonEmpty(...getMapValues(keywordValues, 'invokeai_metadata'));
  const invokeGraphRaw = firstNonEmpty(...getMapValues(keywordValues, 'invokeai_graph'));
  if (invokeMetadataRaw || invokeGraphRaw) {
    const rows = buildInvokeRows(
      invokeMetadataRaw ? safeJsonParse(invokeMetadataRaw) ?? invokeMetadataRaw : undefined,
      invokeGraphRaw ? safeJsonParse(invokeGraphRaw) ?? invokeGraphRaw : undefined
    );
    if (rows.length > 0) return { source: 'InvokeAI', rows };
  }

  const comfyPromptRaw = firstNonEmpty(...getMapValues(keywordValues, 'prompt'));
  const comfyWorkflowRaw = firstNonEmpty(...getMapValues(keywordValues, 'workflow'));
  const comfyGenerationRaw = firstNonEmpty(...getMapValues(keywordValues, 'generation_data'));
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

  const parameters = firstNonEmpty(...getMapValues(keywordValues, 'parameters'));
  if (parameters) {
    return { source: 'A1111/Forge', rows: buildA1111Rows(parameters) };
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

export const extractGenerationMetadata = async (
  imageBytes: Uint8Array
): Promise<GenerationMetadataSummary | null> => {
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
