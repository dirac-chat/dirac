import { MediaTooLargeError } from './mediaTooLarge';
import { receivedBlob } from './receivedMedia';
import { objectUrlFor } from './objectUrls';
import { withMediaOwner } from '../../../sw-local';
import { SERVER_BASE, serverHostAvailable } from '../../../backend/serverHost';

export { MediaTooLargeError };

/**
 * What the media loaders need to know about the account they load for. The
 * access token is absent where the service worker adds it to requests.
 */
export type MediaClient = {
  /** Stable across providers for the same signed-in account. */
  owner?: { slot: string; signIn?: string };
  getHomeserverUrl(): string;
  getUserId(): string | null;
  getAccessToken(): string | null;
  mxcUrlToHttp(
    mxcUrl: string,
    width?: number,
    height?: number,
    resizeMethod?: string,
    allowDirectLinks?: boolean,
    allowRedirects?: boolean,
    useAuthentication?: boolean
  ): string | null;
};

/**
 * The address a piece of Matrix media loads from: a thumbnail when a size is
 * given, the original otherwise. These are the authenticated endpoints; the
 * request needs the account's token.
 */
export const mxcToHttp = (
  baseUrl: string,
  mxcUrl: string,
  width?: number,
  height?: number,
  resizeMethod?: string,
  allowRedirects?: boolean
): string | null => {
  const [, serverName, mediaId] = mxcUrl.match(/^mxc:\/\/([^/]+)\/([^/?#]+)/) ?? [];
  if (!serverName || !mediaId) return null;

  const thumbnail = width !== undefined || height !== undefined || resizeMethod !== undefined;
  const url = new URL(
    `/_matrix/client/v1/media/${thumbnail ? 'thumbnail' : 'download'}/${encodeURIComponent(
      serverName
    )}/${encodeURIComponent(mediaId)}`,
    baseUrl
  );
  if (width !== undefined) url.searchParams.set('width', String(Math.round(width)));
  if (height !== undefined) url.searchParams.set('height', String(Math.round(height)));
  if (resizeMethod !== undefined) url.searchParams.set('method', resizeMethod);
  if (allowRedirects) url.searchParams.set('allow_redirect', 'true');
  return url.href;
};

/** The scheme the desktop and mobile apps' backend serves media under. */
const NATIVE_MEDIA_SCHEME = 'dirac-media';

type TauriInternals = { convertFileSrc?: (path: string, protocol: string) => string };

/**
 * Where the backend of the desktop and mobile apps serves media, ending in a
 * slash; undefined in a browser. The form depends on the platform's webview:
 * `dirac-media://localhost/` or `http://dirac-media.localhost/`. A page a
 * Dirac server serves takes media from the server's backend the same way,
 * at the same addresses under `/_dirac/media/` of its own origin.
 */
export const nativeMediaBase = (): string | undefined => {
  if (typeof window === 'undefined') return undefined;
  if (serverHostAvailable()) return `${window.location.origin}${SERVER_BASE}/media/`;
  const internals = (window as Window & { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  const base = internals?.convertFileSrc?.('', NATIVE_MEDIA_SCHEME);
  if (!base) return undefined;
  return base.endsWith('/') ? base : `${base}/`;
};

/**
 * Whether `src` names the backend's media scheme, in either form a webview
 * gives it (`dirac-media://localhost/...` or `http://dirac-media.localhost/...`),
 * whether or not this page runs in the app. Such an address can carry an
 * attachment's key, and only the webview may ask for it.
 */
export const isNativeMediaAddress = (src: string): boolean => {
  let url: URL;
  try {
    url = new URL(src.trim());
  } catch {
    return src.trim().toLowerCase().startsWith(`${NATIVE_MEDIA_SCHEME}:`);
  }
  if (url.protocol === `${NATIVE_MEDIA_SCHEME}:`) return true;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return (
    host === `${NATIVE_MEDIA_SCHEME}.localhost` ||
    host.endsWith(`.${NATIVE_MEDIA_SCHEME}.localhost`)
  );
};

/**
 * Whether a download that failed in the webview may be asked for again
 * through the native HTTP client, outside the webview's policies: only a
 * plain http(s) address, never the backend's media scheme, and never in the
 * Android app (`onAndroid`), whose connections off the device are https
 * only and go through the backend's rules, which that client does not keep.
 */
export const mayRetryOutsideWebview = (
  src: string,
  onAndroid = /Android/i.test(globalThis.navigator?.userAgent ?? '')
): boolean => !onAndroid && /^https?:/i.test(src.trim()) && !isNativeMediaAddress(src);

/**
 * Whether a download of `src` that failed in the webview of the desktop or
 * Android app is fetched by the backend instead: a plain http(s) address
 * outside the app's media scheme, such as a linked picture whose server
 * sends no CORS headers. The backend fetches it under its rules for linked
 * pictures (public websites only, plain http only after the user picked
 * where to save it) and without any token. Addresses of the homeserver
 * itself are not linked pictures (see `useMediaDownload`).
 */
export const fetchedByBackendOnFailure = (src: string): boolean =>
  /^https?:/i.test(src.trim()) && !isNativeMediaAddress(src);

/** Whether `src` is an address the apps' backend serves. */
export const isNativeMediaSrc = (src: string): boolean => {
  const base = nativeMediaBase();
  return !!base && src.startsWith(base);
};

/**
 * How long the page keeps asking for a file the backend is still fetching: as
 * long as the largest one put together here takes over a plane's network. The
 * backend itself ends a fetch in which nothing comes.
 */
const NATIVE_PATIENCE_MS = 90 * 60_000;

/**
 * The status with which the apps' backend refuses to answer a large file
 * whole, where the webview copies every answer into one array of the Java
 * heap (Android): the page asks for it in ranges instead.
 */
const WHOLE_REFUSED = 413;

/**
 * The largest file put together in the page from ranges, for a reader that
 * needs it whole (a picture, a PDF, a text file). Every part and then the
 * whole sit in the page's memory together, so a file this size takes about
 * twice that while it is assembled: 64 MiB keeps that near the size of the
 * largest answer the backend gives whole (32 MiB) times four, which an
 * Android renderer holds, while pictures and documents people send are far
 * smaller. A larger file is refused as {@link MEDIA_TOO_LARGE}, and the user
 * saves it instead.
 */
export const ASSEMBLE_LIMIT = 64 * 1024 * 1024;

/** The status of a file too large to be read whole in the page. */
export const MEDIA_TOO_LARGE = 413;

/**
 * The query parameter with which the page asks the apps' backend to read no
 * more than so many bytes of a file and to refuse a larger one as
 * {@link MEDIA_TOO_LARGE} (`within` in `backend/host-tauri/src/media.rs`).
 */
const WITHIN = 'within';

/** `src` with the apps' backend asked to read no more than `maxBytes` of it. */
export const nativeWithin = (src: string, maxBytes: number): string => {
  if (!isNativeMediaSrc(src)) return src;
  try {
    const url = new URL(src);
    url.searchParams.set(WITHIN, String(maxBytes));
    return url.href;
  } catch {
    return src;
  }
};

/** The query parameter of the one below (`backend/core/src/media_http.rs`). */
const HEAD = 'head';

/** The address at which the apps' backend answers only the first `bytes` of the file at `src`. */
export const nativeHead = (src: string, bytes: number): string => {
  if (!isNativeMediaSrc(src)) return src;
  const url = new URL(src);
  url.searchParams.set(HEAD, String(bytes));
  return url.href;
};

/** The query parameters of the two below (`backend/host-tauri/src/media.rs`). */
const PACK = 'pack';
const KEPT = 'kept';

/**
 * `src` as a picture an emoji or sticker pack offers: the apps' backend then
 * serves it also when a sticker message that held it was deleted.
 */
export const nativeFromPack = (src: string): string => {
  if (!isNativeMediaSrc(src)) return src;
  const url = new URL(src);
  url.searchParams.set(PACK, 'true');
  return url.href;
};

/**
 * The address at which the apps' backend answers `src` from what it keeps on
 * this device, never from the homeserver, and 404 when it keeps nothing;
 * undefined where no such backend serves it.
 */
export const nativeKept = (src: string): string | undefined => {
  if (!isNativeMediaSrc(src)) return undefined;
  const url = new URL(src);
  url.searchParams.set(KEPT, 'true');
  return url.href;
};

const asksWithin = (src: string): boolean => {
  try {
    return new URL(src).searchParams.has(WITHIN);
  } catch {
    return false;
  }
};

/**
 * The body of `response`, read no further than `maxBytes`. A larger body is
 * refused as {@link MediaTooLargeError} whatever its `Content-Length` says,
 * missing or understated, and the rest of it is not read.
 */
export const readWithin = async (response: Response, maxBytes: number): Promise<Blob> => {
  const type = response.headers.get('Content-Type') ?? '';
  if (Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new MediaTooLargeError();
  }
  const reader = response.body?.getReader();
  if (!reader) return new Blob([], { type });
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      // eslint-disable-next-line no-await-in-loop
      await reader.cancel().catch(() => undefined);
      throw new MediaTooLargeError();
    }
    parts.push(value);
  }
  return new Blob(parts as BlobPart[], { type });
};

const tooLarge = (): Response =>
  new Response(null, { status: MEDIA_TOO_LARGE, statusText: 'too large to preview' });

const hasRange = (init: RequestInit): boolean => new Headers(init.headers).has('Range');

/** The start and size a `Content-Range` answer states. */
const contentRange = (header: string | null): { start: number; total: number } | undefined => {
  const match = header?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (!match) return undefined;
  return { start: Number(match[1]), total: Number(match[3]) };
};

/**
 * A file of the apps' backend, asked for a range at a time (each answer is
 * at most a few MiB) and put together in the page. Answers as a whole
 * download would; a refusal along the way is answered as it came.
 */
const fetchInRanges = async (
  src: string,
  init: RequestInit,
  fetchPart: (init: RequestInit) => Promise<Response>
): Promise<Response> => {
  const parts: Blob[] = [];
  let offset = 0;
  let total = 0;
  let type = '';
  do {
    const headers = new Headers(init.headers);
    headers.set('Range', `bytes=${offset}-`);
    // eslint-disable-next-line no-await-in-loop
    const response = await fetchPart({ ...init, headers });
    if (response.status !== 206) return response;
    const range = contentRange(response.headers.get('Content-Range'));
    if (!range || range.start !== offset) {
      return new Response(null, { status: 502, statusText: 'unexpected range' });
    }
    if (range.total > ASSEMBLE_LIMIT) return tooLarge();
    // eslint-disable-next-line no-await-in-loop
    const part = await response.blob();
    if (part.size === 0) return new Response(null, { status: 502, statusText: 'empty range' });
    parts.push(part);
    offset += part.size;
    total = range.total;
    type = type || (response.headers.get('Content-Type') ?? '');
  } while (offset < total);
  const headers: Record<string, string> = { 'Content-Length': String(total) };
  if (type) headers['Content-Type'] = type;
  return new Response(new Blob(parts, type ? { type } : undefined), { status: 200, headers });
};

/**
 * `fetch` for the apps' backend. On Android the backend answers within a few
 * seconds (the webview gives up on a slow answer and the request fails), so a
 * file it is still fetching gets a 503 that says when to ask again; this asks
 * again until the file is there. A file too large to be answered at once
 * there is asked for in ranges. Anything else is answered as it is.
 */
export const fetchNative = async (
  src: string,
  init: RequestInit = {},
  until = Date.now() + NATIVE_PATIENCE_MS
): Promise<Response> => {
  const response = await fetch(src, init);
  if (
    response.status === WHOLE_REFUSED &&
    isNativeMediaSrc(src) &&
    !hasRange(init) &&
    // A file larger than the page asked for is not read in ranges either.
    !asksWithin(src) &&
    (init.method ?? 'GET').toUpperCase() === 'GET'
  ) {
    // The backend says how large the file is when it knows: one too large
    // to assemble is not asked for at all.
    if (Number(response.headers.get('Dirac-Size')) > ASSEMBLE_LIMIT) return tooLarge();
    return fetchInRanges(src, init, (part) => fetchNative(src, part, until));
  }
  const retryAfter = Number(response.headers.get('Retry-After'));
  if (
    response.status !== 503 ||
    !(retryAfter > 0) ||
    !isNativeMediaSrc(src) ||
    init.signal?.aborted ||
    Date.now() > until
  ) {
    return response;
  }
  await new Promise((resolve) => {
    setTimeout(resolve, retryAfter * 1000);
  });
  // Given up meanwhile (the viewer closed): the backend stops the fetch once
  // nobody asks for it.
  if (init.signal?.aborted) return response;
  return fetchNative(src, init, until);
};

/**
 * The address a piece of Matrix media loads from in the desktop and mobile
 * apps: the backend fetches it for the account, from its cache or the
 * homeserver (`backend/host-tauri/src/media.rs`).
 */
export const mxcToNative = (
  base: string,
  userId: string,
  mxcUrl: string,
  width?: number,
  height?: number,
  resizeMethod?: string
): string | null => {
  const [, serverName, mediaId] = mxcUrl.match(/^mxc:\/\/([^/]+)\/([^/?#]+)/) ?? [];
  if (!serverName || !mediaId) return null;
  const thumbnail = width !== undefined || height !== undefined || resizeMethod !== undefined;
  const url = new URL(
    `${base}${encodeURIComponent(userId)}/${
      thumbnail ? 'thumbnail' : 'download'
    }/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`
  );
  if (thumbnail) {
    url.searchParams.set('width', String(Math.round(width ?? height ?? 96)));
    url.searchParams.set('height', String(Math.round(height ?? width ?? 96)));
  }
  if (resizeMethod !== undefined) url.searchParams.set('method', resizeMethod);
  return url.href;
};

/**
 * What a piece of media is shown for: an event of a room, or the room
 * itself. The apps' backend notes it beside the media it keeps, and drops
 * them once that event is deleted or the room is left.
 */
export type MediaShownFor = { roomId: string; eventId?: string };

/** The query parameters of a native media address that name what it is shown for. */
const SHOWN_FOR_PARAMS = ['room', 'event'] as const;

/**
 * `src` naming what it is shown for, when it is an address the apps'
 * backend serves; any other address as it is.
 */
export const mediaShownFor = (src: string, shownFor: MediaShownFor | undefined): string => {
  if (!shownFor || !isNativeMediaSrc(src)) return src;
  try {
    const url = new URL(src);
    url.searchParams.set('room', shownFor.roomId);
    if (shownFor.eventId) url.searchParams.set('event', shownFor.eventId);
    else url.searchParams.delete('event');
    return url.href;
  } catch {
    return src;
  }
};

/**
 * The parts of a native media address after its base: account, kind,
 * server and media ID. The apps' base has no path; a Dirac server's is
 * `/_dirac/media/`.
 */
export const nativeSegments = (url: URL, base: string): string[] => {
  const basePath = new URL(base).pathname;
  const path = url.pathname.startsWith(basePath)
    ? url.pathname.slice(basePath.length)
    : url.pathname;
  return path.split('/').filter(Boolean);
};

const base64Url = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * The address the backend of the desktop and mobile apps serves a file at,
 * decrypted when the event's `file` is given. Undefined in a browser, where
 * media is fetched and decrypted in the page.
 */
export const nativeMediaSrc = (
  mx: Pick<MediaClient, 'getUserId'>,
  mxcUrl: string,
  encrypted?: object
): string | undefined => {
  const base = nativeMediaBase();
  const userId = mx.getUserId();
  if (!base || !userId) return undefined;
  const plain = mxcToNative(base, userId, mxcUrl);
  if (!plain || !encrypted) return plain ?? undefined;
  const url = new URL(plain);
  url.pathname = url.pathname.replace(/\/download\//, '/encrypted/');
  url.searchParams.set('file', base64Url(JSON.stringify({ ...encrypted, url: mxcUrl })));
  return url.href;
};

/**
 * The address at which the apps' backend serves `src` decrypted, when `src` is
 * one of its download addresses (what `mxcUrlToHttp` gives in the apps).
 * Undefined in a browser, and for thumbnails the homeserver made, which are
 * never encrypted.
 */
export const nativeDecryptingSrc = (src: string, encrypted: object): string | undefined => {
  const base = nativeMediaBase();
  if (!base || !src.startsWith(base)) return undefined;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return undefined;
  }
  const [account, kind, server, mediaId] = nativeSegments(url, base);
  if (kind !== 'download' || !account || !server || !mediaId) return undefined;
  const mxcUrl = `mxc://${decodeURIComponent(server)}/${decodeURIComponent(mediaId)}`;
  // The key is the one of the file at that address, or nothing is decrypted.
  const { url: keyFor } = encrypted as { url?: unknown };
  if (keyFor !== undefined && keyFor !== mxcUrl) return undefined;
  url.pathname = url.pathname.replace(/\/download\//, '/encrypted/');
  // What the address is shown for stays; the rest belongs to the download.
  const shownFor = SHOWN_FOR_PARAMS.map((name) => [name, url.searchParams.get(name)] as const);
  url.search = '';
  url.searchParams.set('file', base64Url(JSON.stringify({ ...encrypted, url: mxcUrl })));
  shownFor.forEach(([name, value]) => {
    if (value !== null) url.searchParams.set(name, value);
  });
  return url.href;
};

/**
 * The address at which a backend with the media pre-fetch serves a thumbnail
 * of the encrypted picture whose thumbnail address `src` is: one it made of
 * the picture, or else the whole picture, decrypted. Undefined for anything
 * but one of its thumbnail addresses.
 */
export const nativeDecryptingThumbnailSrc = (
  src: string,
  encrypted: object
): string | undefined => {
  const base = nativeMediaBase();
  if (!base || !src.startsWith(base)) return undefined;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return undefined;
  }
  const [account, kind, server, mediaId] = nativeSegments(url, base);
  if (kind !== 'thumbnail' || !account || !server || !mediaId) return undefined;
  const mxcUrl = `mxc://${decodeURIComponent(server)}/${decodeURIComponent(mediaId)}`;
  const { url: keyFor } = encrypted as { url?: unknown };
  if (keyFor !== undefined && keyFor !== mxcUrl) return undefined;
  url.pathname = url.pathname.replace(/\/thumbnail\//, '/encrypted/');
  url.searchParams.set('file', base64Url(JSON.stringify({ ...encrypted, url: mxcUrl })));
  return url.href;
};

/**
 * The type a decrypted file is labeled with: the one its event declares, but
 * for a thumbnail made by the backend, which is a JPEG or a PNG whatever the
 * picture was, the one the backend read of the bytes it answered.
 */
export const servedType = (declared: string, answered: string, madeThumbnail: boolean): string =>
  madeThumbnail && answered.startsWith('image/') ? answered : declared;

/**
 * What a `<video>` or `<audio>` element plays a file from in the desktop and
 * mobile apps; undefined in a browser. Where the webview serves the backend's
 * scheme over http (Windows, Android) the player streams from it, with the
 * range requests it makes to seek. WebKitGTK's player cannot load from a
 * custom scheme at all, so where the scheme is a scheme of its own (Linux,
 * and macOS until checked there) the file, decrypted by the backend, is
 * handed to the player as a blob. Aborting `signal` stops asking for it.
 */
export const nativePlayableSrc = async (
  mx: Pick<MediaClient, 'getUserId'>,
  mxcUrl: string,
  encrypted?: object,
  signal?: AbortSignal,
  shownFor?: MediaShownFor
): Promise<string | undefined> => {
  const plain = nativeMediaSrc(mx, mxcUrl, encrypted);
  if (!plain) return plain;
  const src = mediaShownFor(plain, shownFor);
  if (/^https?:/.test(src)) {
    // The player gives up on a file the backend is still fetching, so the
    // backend has it first.
    const ready = await fetchNative(src, { headers: { Range: 'bytes=0-0' }, signal });
    // Larger than the app may hold to play it (Android: `HELD_LIMIT` in
    // `media.rs`).
    if (ready.status === MEDIA_TOO_LARGE) throw new MediaTooLargeError();
    if (!ready.ok) throw new Error(`Media download failed: ${ready.status}`);
    return src;
  }
  const response = await fetchNative(src, { signal });
  if (!response.ok) throw new Error(`Media download failed: ${response.status}`);
  return objectUrlFor(receivedBlob(await response.blob(), 'playback'));
};

/** `MediaError.MEDIA_ERR_NETWORK`: a request of the player failed. */
const PLAYER_REQUEST_FAILED = 2;

/**
 * Loads a player again where it was after one of its requests failed
 * because the apps' backend no longer held the file and could not fetch it
 * again in time: where memory is short (Android) the backend holds one large
 * file at a time, so another video opened meanwhile takes its place, and
 * the player cannot ask again by itself. Waits until the backend has the
 * file once more, then plays on (or stays paused) at the same time. False
 * when the player's file is not one of the backend's, the failure was
 * something else, or the file cannot be had.
 */
export const resumeNativePlayer = async (
  element: HTMLMediaElement,
  signal?: AbortSignal
): Promise<boolean> => {
  const src = element.currentSrc || element.src;
  if (!/^https?:/.test(src) || !isNativeMediaSrc(src)) return false;
  if (element.error && element.error.code !== PLAYER_REQUEST_FAILED) return false;
  const at = element.currentTime;
  const playing = !element.paused;
  try {
    const ready = await fetchNative(src, { headers: { Range: 'bytes=0-0' }, signal });
    if (!ready.ok || signal?.aborted) return false;
  } catch {
    return false;
  }
  element.addEventListener(
    'loadedmetadata',
    () => {
      // eslint-disable-next-line no-param-reassign
      element.currentTime = at;
      // The player starts on its own (`autoplay`); one the user paused stays
      // paused.
      if (playing) element.play().catch(() => undefined);
      else element.pause();
    },
    { once: true }
  );
  element.load();
  return true;
};

/**
 * The `mxc://` address behind a media address this app made, whichever host
 * serves it: the homeserver's media endpoints, or the native backend's.
 */
export const mediaUrlMxc = (mx: Pick<MediaClient, 'getHomeserverUrl'>, source: string) => {
  try {
    const native = nativeMediaBase();
    if (native && source.startsWith(native)) {
      const [, kind, server, mediaId] = nativeSegments(new URL(source), native);
      if ((kind !== 'thumbnail' && kind !== 'download') || !server || !mediaId) return undefined;
      return `mxc://${decodeURIComponent(server)}/${decodeURIComponent(mediaId)}`;
    }
    const url = new URL(source);
    if (url.origin !== new URL(mx.getHomeserverUrl()).origin) return undefined;
    const match = url.pathname.match(
      /\/_matrix\/(?:client\/v1\/media|media\/v[13])\/(?:thumbnail|download)\/([^/]+)\/([^/]+)(?:\/[^/]*)?$/
    );
    return match
      ? `mxc://${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The media client of an account. In a browser the service worker
 * authorizes its requests; in the desktop and mobile apps the backend serves
 * them.
 */
export const makeMediaClient = (
  baseUrl: string,
  userId: string,
  slot?: string,
  signIn?: string
): MediaClient => {
  const native = nativeMediaBase();
  return {
    owner: slot ? { slot, signIn } : undefined,
    getHomeserverUrl: () => baseUrl,
    getUserId: () => userId,
    getAccessToken: () => null,
    mxcUrlToHttp: (mxcUrl, width, height, resizeMethod, _allowDirectLinks, allowRedirects) => {
      if (native) return mxcToNative(native, userId, mxcUrl, width, height, resizeMethod);
      const url = mxcToHttp(baseUrl, mxcUrl, width, height, resizeMethod, allowRedirects);
      // The address names the account and its sign-in: the service worker
      // lends that sign-in's token alone, and asks that account's worker for
      // a file the send queue holds.
      return url && slot ? withMediaOwner(url, slot, signIn) : url;
    },
  };
};
