import { withType } from '../../backend/hostFile';

/** The type of a file of which nothing is known but that it is one. */
export const FALLBACK_MIMETYPE = 'application/octet-stream';

/** Text whose name does not say so, but whose type does. */
export const READABLE_TEXT_MIME_TYPES = [
  'application/ecmascript',
  'application/javascript',
  'application/json',
  'application/x-sh',
  'application/xhtml+xml',
  'application/xml',
  'text/css',
  'text/csv',
  'text/html',
  'text/javascript',
  'text/markdown',
  'text/plain',
  'text/tab-separated-values',
  'text/x-c',
  'text/x-java-source,java',
  'text/yaml',
];

/** What a browser shows or plays by itself. */
const SHOWN_MIME_TYPES = [
  'application/pdf',
  'audio/aac',
  'audio/flac',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/wave',
  'audio/webm',
  'audio/x-flac',
  'audio/x-pn-wav',
  'audio/x-wav',
  'image/apng',
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/ogg',
  'video/webm',
];

const KNOWN_MIME_TYPES = new Set([...SHOWN_MIME_TYPES, ...READABLE_TEXT_MIME_TYPES]);

/** A type as it is compared: in small letters, without what follows a semicolon. */
export const normalizeMimeType = (mimeType: unknown): string | undefined => {
  if (typeof mimeType !== 'string') return undefined;
  return mimeType.split(';', 1)[0].trim().toLowerCase() || undefined;
};

/** A type that every client knows for what is said to be `mimeType`, or that of mere bytes. */
export const knownMimeType = (mimeType: unknown): string => {
  const type = normalizeMimeType(mimeType) ?? '';
  // Chromium plays it as what it nearly is, and not under its own name.
  if (type === 'video/quicktime') return 'video/mp4';
  return KNOWN_MIME_TYPES.has(type) ? type : FALLBACK_MIMETYPE;
};

/** A picked file under a type that every client knows, or as mere bytes. */
export const safeFile = (file: File): File => {
  const type = knownMimeType(file.type);
  return file.type === type ? file : withType(file, type);
};

/** A file's name without its ending. One that is nothing but an ending is kept. */
export const getFileNameWithoutExt = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};

/** Whether the name or type of a picture says that it moves. */
export const isAnimatedImageSource = (name?: unknown, mimeType?: string): boolean => {
  const type = normalizeMimeType(mimeType);
  if (type === 'image/gif' || type === 'image/apng') return true;
  return typeof name === 'string' && /\.(?:gif|apng)$/i.test(name);
};

/** The names an SVG goes by. It can hold more than a picture, so none is drawn. */
const DRAWING_MIME_TYPES = ['image/svg+xml', 'image/svg', 'image/svg-xml'];

export const isDrawingMimeType = (mimeType: unknown): boolean =>
  DRAWING_MIME_TYPES.includes(normalizeMimeType(mimeType) ?? '');
