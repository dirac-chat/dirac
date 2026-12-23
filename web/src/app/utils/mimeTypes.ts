/** The type of a file of which nothing is known but that it is one. */
export const FALLBACK_MIMETYPE = 'application/octet-stream';

/** Text whose name does not say so, but whose type does. */
export const READABLE_TEXT_MIME_TYPES = [
  'text/plain',
  'text/css',
  'text/csv',
  'text/html',
  'text/javascript',
  'text/markdown',
  'text/xml',
  'text/yaml',
  'text/x-c',
  'text/x-c++',
  'text/x-csharp',
  'text/x-diff',
  'text/x-go',
  'text/x-java',
  'text/x-java-source,java',
  'text/x-kotlin',
  'text/x-lua',
  'text/x-markdown',
  'text/x-php',
  'text/x-python',
  'text/x-ruby',
  'text/x-rust',
  'text/x-scala',
  'text/x-sh',
  'text/x-sql',
  'text/x-swift',
  'text/x-toml',
  'text/x-yaml',
  'application/javascript',
  'application/json',
  'application/sql',
  'application/toml',
  'application/typescript',
  'application/x-httpd-php',
  'application/x-javascript',
  'application/x-sh',
  'application/x-yaml',
  'application/xml',
  'application/yaml',
];

/** What a browser shows or plays by itself. */
const SHOWN_MIME_TYPES = [
  'application/ogg',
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
  'audio/x-m4a',
  'audio/x-pn-wav',
  'audio/x-wav',
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
  'video/mp4',
  'video/ogg',
  'video/quicktime',
  'video/webm',
];

const KNOWN_MIME_TYPES = new Set([...SHOWN_MIME_TYPES, ...READABLE_TEXT_MIME_TYPES]);

/** A type as it is compared: in small letters, without what follows a semicolon. */
export const normalizeMimeType = (mimeType: unknown): string | undefined => {
  if (typeof mimeType !== 'string') return undefined;
  return mimeType.split(';', 1)[0].trim().toLowerCase() || undefined;
};

/** A picked file under a type that every client knows, or as mere bytes. */
export const safeFile = (file: File): File => {
  const type = normalizeMimeType(file.type) ?? '';
  const safe = KNOWN_MIME_TYPES.has(type) ? type : FALLBACK_MIMETYPE;
  if (file.type === safe) return file;
  return new File([file], file.name, { type: safe, lastModified: file.lastModified });
};

/** A file's name without its ending. One that is nothing but an ending is kept. */
export const getFileNameWithoutExt = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};

/** Whether the name or type of a picture says that it moves. */
export const isAnimatedImageSource = (name?: string, mimeType?: string): boolean => {
  const type = normalizeMimeType(mimeType);
  if (type === 'image/gif' || type === 'image/apng') return true;
  return /\.(?:gif|apng)$/i.test(name?.trim() ?? '');
};
