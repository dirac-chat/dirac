// Resolve the filename an attachment should be saved under.
//
// The base rule: honor the uploader's filename. In Matrix that is
// `content.filename` (or `content.body` when there is no separate filename). For
// link-preview / external images there is no filename, so we derive one from the
// source URL. A missing extension is filled in from the MIME type.
//
// On top of that we can append a short, deterministic suffix *before* the
// extension — "report.pdf" -> "report-a3f9.pdf" — so that distinct files never
// share a name. This exists because Android's Storage Access Framework, on a
// name collision, appends its counter *after* the extension ("report.pdf (1)"),
// producing an unopenable file; giving every download a unique name up front
// stops it from ever needing to. The suffix is derived from a stable per-upload
// identifier (the encrypted hash, else the mxc id, else the source URL), so the
// same file always resolves to the same name — re-downloading does not pile up
// copies. See `DownloadSuffixMode` for when it is applied.

// Characters that are illegal in filenames on common filesystems (plus control chars).
// eslint-disable-next-line no-control-regex
const FILENAME_UNSAFE_CHARS = /[\\/:*?"<>|\x00-\x1f]/g;

// Invisible characters that change the direction text is drawn in.
const DIRECTION_CHARS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// Characters that show nothing, without those that join letters or emoji.
const INVISIBLE_CHARS = /\u00ad|\u200b|\u2060|\ufeff/g;
// Blanks of every kind and lines; a few letters are drawn as blanks too.
const BLANKS = /(?:\s|\u115f|\u1160|\u2800|\u3164|\uffa0)+/g;

/**
 * A received file name as it is shown: in one line, and every character where
 * it stands in the name, so that the end that is read is the end the file has.
 */
export const shownFileName = (name: string): string =>
  name.replace(DIRECTION_CHARS, '').replace(INVISIBLE_CHARS, '').replace(BLANKS, ' ').trim();

/** The ending a file name has, in lower case: "zip" for "photos.zip". */
export const fileNameEnding = (name: string): string | undefined =>
  shownFileName(name)
    .match(/[^.]\.([a-z0-9]{1,12})$/i)?.[1]
    .toLowerCase();

/** A name this long can be cut where it shows; its last part then always does. */
const LONG_NAME = 32;
const LAST_PART = 14;

/** A shown name as the part that may be cut and the last part, with the ending. */
export const splitFileName = (name: string): [start: string, end: string] => {
  const parts = Array.from(name);
  if (parts.length <= LONG_NAME) return [name, ''];
  return [parts.slice(0, -LAST_PART).join(''), parts.slice(-LAST_PART).join('')];
};

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/heic-sequence': 'heics',
  'image/heif-sequence': 'heifs',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

// Extensions are not limited to five characters (e.g. .mrpack, .torrent).
export const hasFileExtension = (name: string): boolean => /\.[a-z0-9]+$/i.test(name.trim());

export const looksLikeUrl = (value: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim()) || /^www\./i.test(value.trim());

/**
 * The type a downloaded file is named by: what the response says, unless it
 * says nothing particular (`application/octet-stream`, or nothing), where
 * the type the event declares wins.
 */
export const namingType = (received?: string | null, declared?: string): string | undefined => {
  const plain = received?.toLowerCase().split(';')[0].trim();
  if (!plain || plain === 'application/octet-stream') return declared ?? received ?? undefined;
  return received ?? undefined;
};

export const extensionFromMime = (mime?: string): string | undefined =>
  mime ? MIME_EXTENSIONS[mime.toLowerCase().split(';')[0].trim()] : undefined;

// Pull a usable extension out of an http(s) media URL — either a real `.ext` suffix
// or Twitter's `?format=jpg` query param. Skips blob:/data: URLs, which carry none.
export const extensionFromUrl = (url?: string): string | undefined => {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return undefined;
  try {
    const parsed = new URL(url, 'https://invalid.local');
    const format = parsed.searchParams.get('format');
    if (format && /^[a-z0-9]+$/i.test(format)) return format.toLowerCase();
    const segment = parsed.pathname.split('/').pop() ?? '';
    const match = segment.match(/\.([a-z0-9]+)$/i);
    return match ? match[1].toLowerCase() : undefined;
  } catch {
    return undefined;
  }
};

// The last path segment of an http(s) URL, minus any extension — e.g. a Twitter
// status URL yields the status id. Skips blob:/data: URLs (opaque UUIDs).
export const baseNameFromUrl = (url?: string): string => {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return '';
  try {
    const parsed = new URL(url, 'https://invalid.local');
    const segment = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? '');
    return segment.replace(/\.[a-z0-9]+$/i, '');
  } catch {
    return '';
  }
};

const MAX_FILENAME_LENGTH = 120;

// Long names are shortened in the stem so the final extension always survives
// ("<very long title>.json" -> "<shorter title>.json", never "<title>.js" or an
// extensionless name that then picks up a fallback extension). Trailing dots
// and spaces are dropped from the cut stem; Windows strips them anyway.
const sanitizeFileName = (name: string): string => {
  const clean = shownFileName(name).replace(FILENAME_UNSAFE_CHARS, '_').replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_FILENAME_LENGTH) return clean;
  const ext = clean.match(/\.[a-z0-9]+$/i)?.[0] ?? '';
  if (ext.length >= MAX_FILENAME_LENGTH / 2) return clean.slice(0, MAX_FILENAME_LENGTH);
  const stem = clean.slice(0, MAX_FILENAME_LENGTH - ext.length).replace(/[. ]+$/, '');
  return `${stem}${ext}`;
};

const extensionFromName = (name: string): string | undefined =>
  name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();

// Names that clients auto-generate for pasted images / screenshots — not
// something the uploader actually typed. Used only to decide whether the
// 'generic' suffix mode applies; correctness on Android does not depend on this
// list being complete (that mode is 'all' there).
const GENERIC_NAME = /^(image|photo|screenshot|video|audio|file|unnamed[ _-]?file)(\.[a-z0-9]+)?$/i;

export const isGenericAttachmentName = (name?: string): boolean => {
  const trimmed = (name ?? '').trim();
  return trimmed.length === 0 || GENERIC_NAME.test(trimmed);
};

// cyrb53 — a small, fast, deterministic non-cryptographic string hash. We only
// need stable, well-distributed bits to fold into a short token, not crypto.
/* eslint-disable no-bitwise */
const cyrb53 = (str: string): number => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
};
/* eslint-enable no-bitwise */

// A 4-character base36 token ([0-9a-z]) derived deterministically from `input`.
export const shortDownloadToken = (input: string): string =>
  cyrb53(input).toString(36).padStart(4, '0').slice(-4);

const insertBeforeExtension = (name: string, suffix: string): string => {
  const match = name.match(/^(.*?)(\.[a-z0-9]+)$/i);
  return match ? `${match[1]}-${suffix}${match[2]}` : `${name}-${suffix}`;
};

// The deterministic per-upload identifier the suffix is derived from: prefer the
// encrypted ciphertext hash, fall back to the mxc/media URL, then any URL.
export const mediaStableId = (
  encInfo?: { hashes?: Record<string, string> },
  ...urls: Array<string | undefined>
): string | undefined =>
  encInfo?.hashes?.sha256 || urls.find((url) => typeof url === 'string' && url.length > 0);

// off     — never append a suffix.
// generic — append only to client-generated placeholder names (image.png, …).
// all     — append to every download. The Android default, since SAF's collision
//           rename corrupts the extension and only universal uniqueness avoids it.
export type DownloadSuffixMode = 'off' | 'generic' | 'all';

export type ResolveDownloadNameOptions = {
  // The uploader's filename (Matrix `content.filename`).
  filename?: string;
  // The message body — the filename when there is no `filename`, otherwise a caption.
  body?: string;
  // What a picture without a file name is of: a person's or room's name. An
  // ending of it is not a file's ("@ada:example.org", "Node.js").
  title?: string;
  mimeType?: string;
  // Media URL, used to recover a name/extension for link-preview images.
  url?: string;
  // Deterministic per-upload id for the suffix (see `mediaStableId`). Falls back
  // to `url`, then the resolved name, when absent.
  stableId?: string;
  // Base label and default extension family for synthesized names.
  kind?: 'image' | 'file';
  suffixMode?: DownloadSuffixMode;
};

export const resolveDownloadName = ({
  filename,
  body,
  title,
  mimeType,
  url,
  stableId,
  kind = 'image',
  suffixMode = 'off',
}: ResolveDownloadNameOptions): string => {
  const raw = shownFileName(filename ?? body ?? title ?? '').trim();
  const named = filename !== undefined || body !== undefined;
  const generic = !raw || looksLikeUrl(raw) ? !baseNameFromUrl(url) : isGenericAttachmentName(raw);

  let base: string;
  // A real, uploader-supplied filename → keep it verbatim (just sanitized).
  if (raw && !looksLikeUrl(raw) && !isGenericAttachmentName(raw)) {
    const sane = sanitizeFileName(raw);
    base =
      named && hasFileExtension(sane)
        ? sane
        : `${sane}.${extensionFromUrl(url) ?? extensionFromMime(mimeType) ?? 'bin'}`;
  } else {
    const ext =
      extensionFromUrl(url) ?? extensionFromMime(mimeType) ?? extensionFromName(raw) ?? 'bin';
    // Link-preview style: no real filename, but the URL carries a usable base.
    const urlBase = sanitizeFileName(baseNameFromUrl(url));
    const label = urlBase || (kind === 'file' ? 'file' : 'image');
    // The URL's final extension was already removed; dots in its stem are part
    // of the name, not a replacement for the recovered extension.
    base = `${label}.${ext}`;
  }

  const applySuffix = suffixMode === 'all' || (suffixMode === 'generic' && generic);
  if (!applySuffix) return base;

  const token = shortDownloadToken(stableId || url || base);
  return insertBeforeExtension(base, token);
};
