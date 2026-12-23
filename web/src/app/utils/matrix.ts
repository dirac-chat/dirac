import { EncryptedAttachmentInfo, decryptAttachment } from 'browser-encrypt-attachment';
import { BackendError } from '../../backend/client';
import type { IImageInfo, IVideoInfo } from '../../types/matrix/common';
import {
  MEDIA_TOO_LARGE,
  MediaClient,
  MediaTooLargeError,
  fetchNative,
  isNativeMediaSrc,
  nativeDecryptingSrc,
  nativeDecryptingThumbnailSrc,
  nativeWithin,
  readWithin,
  servedType,
} from './media/mediaClient';
import { isServerName as isHost } from './serverName';

export { MediaTooLargeError };

/**
 * Whether a text names a server, as the commands about people take it: its
 * last part is of letters, such as "org", so that neither an IP address nor
 * "localhost" is one. It may have a `*` or `?`, as in a room's server list.
 */
export const isServerName = (serverName: string): boolean => {
  const name = serverName.replace(/[*?]/g, 'x');
  if (!isHost(name)) return false;
  const [host] = name.split(':', 1);
  const labels = host.split('.').filter(Boolean);
  // The letters of other scripts are written as "xn--" and more.
  return labels.length > 1 && /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(labels[labels.length - 1]);
};

/** The name and the server of an ID; undefined for what is no such ID. */
const partsOf = (id: string): { localPart: string; server: string } | undefined => {
  if (!/^[@$+#]/.test(id) || /\s/.test(id)) return undefined;
  const colon = id.indexOf(':');
  const localPart = id.slice(1, colon);
  const server = id.slice(colon + 1);
  return colon !== -1 && localPart && server ? { localPart, server } : undefined;
};

export const getMxIdLocalPart = (userId: string): string | undefined => partsOf(userId)?.localPart;

/** The server of an ID, with its port. */
export const getMxIdServer = (userId: string): string | undefined => partsOf(userId)?.server;

export const isUserId = (id: string): boolean => id.startsWith('@') && !!partsOf(id);

export const isRoomAlias = (id: string): boolean => id.startsWith('#') && !!partsOf(id);

/** Rooms of newer versions have no server in their ID. */
export const isRoomId = (id: string): boolean => id.startsWith('!');

export type TUploadContent = File | Blob;

export const getImageInfo = (img: HTMLImageElement, fileOrBlob: File | Blob): IImageInfo => ({
  w: img.width,
  h: img.height,
  mimetype: fileOrBlob.type,
  size: fileOrBlob.size,
});

export const getVideoInfo = (video: HTMLVideoElement, fileOrBlob: File | Blob): IVideoInfo => ({
  w: video.videoWidth,
  h: video.videoHeight,
  mimetype: fileOrBlob.type,
  size: fileOrBlob.size,
  // A recording may not say how long it is.
  duration: Number.isFinite(video.duration) ? Math.floor(video.duration * 1000) : undefined,
});

export const mxcUrlToHttp = (
  mx: Pick<MediaClient, 'mxcUrlToHttp'>,
  mxcUrl: string,
  useAuthentication?: boolean,
  width?: number,
  height?: number,
  resizeMethod?: string,
  allowDirectLinks?: boolean,
  allowRedirects?: boolean
): string | null =>
  mx.mxcUrlToHttp(
    mxcUrl,
    width,
    height,
    resizeMethod,
    allowDirectLinks,
    allowRedirects,
    useAuthentication
  );

export const isSameOrigin = (src: string, baseUrl: string): boolean => {
  try {
    const { origin } = new URL(src);
    // Addresses without an origin of their own all say "null".
    return origin !== 'null' && origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
};

/** The access token for a request to the homeserver, and for no other. */
export const tokenForSameOrigin = (
  src: string,
  baseUrl: string,
  token: string | null | undefined
): string | null | undefined => (isSameOrigin(src, baseUrl) ? token : undefined);

const requestInit = (accessToken?: string | null, signal?: AbortSignal): RequestInit => ({
  headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
  signal,
});

const refused = (response: Response): Error =>
  new Error(`Media download failed: ${response.status}`);

/** A file, of which no more than `maxBytes` is read. */
export const downloadMedia = async (
  src: string,
  accessToken?: string | null,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<Blob> => {
  const response = await fetchNative(
    maxBytes === undefined ? src : nativeWithin(src, maxBytes),
    requestInit(accessToken, signal)
  );
  if (response.status === MEDIA_TOO_LARGE && isNativeMediaSrc(src)) throw new MediaTooLargeError();
  if (!response.ok) throw refused(response);
  return maxBytes === undefined ? response.blob() : readWithin(response, maxBytes);
};

export const downloadEncryptedMedia = async (
  src: string,
  decryptContent: (buf: ArrayBuffer) => Promise<Blob>,
  accessToken?: string | null,
  maxBytes?: number
): Promise<Blob> => {
  const encrypted = await downloadMedia(src, accessToken, undefined, maxBytes);
  return decryptContent(await encrypted.arrayBuffer());
};

/** Decrypts a file; one that was changed on its way rejects. */
export const decryptFile = async (
  dataBuffer: ArrayBuffer,
  type: string,
  encInfo: EncryptedAttachmentInfo
): Promise<Blob> => new Blob([await decryptAttachment(dataBuffer, encInfo)], { type });

/**
 * An encrypted file, decrypted: by the page in a browser, and by the backend
 * in the apps, which needs no token for it.
 */
export const downloadDecryptedMedia = async (
  src: string,
  type: string,
  encInfo: EncryptedAttachmentInfo,
  accessToken?: string | null,
  maxBytes?: number
): Promise<Blob> => {
  const thumbnailSrc = nativeDecryptingThumbnailSrc(src, encInfo);
  const decryptedSrc = thumbnailSrc ?? nativeDecryptingSrc(src, encInfo);
  if (decryptedSrc) {
    const blob = await downloadMedia(decryptedSrc, null, undefined, maxBytes);
    return blob.slice(0, blob.size, servedType(type, blob.type, thumbnailSrc !== undefined));
  }
  return downloadEncryptedMedia(
    src,
    (buffer) => decryptFile(buffer, type, encInfo),
    accessToken,
    maxBytes
  );
};

/** How many bytes have come, of how many if the server says so. */
export type DownloadProgress = { received: number; total?: number };

type DownloadMediaOptions = {
  accessToken?: string | null;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  fetchImpl?: (src: string, init?: RequestInit) => Promise<Response>;
};

export const downloadMediaWithProgress = async (
  src: string,
  { accessToken, signal, onProgress, fetchImpl = fetchNative }: DownloadMediaOptions = {}
): Promise<Blob> => {
  const response = await fetchImpl(src, requestInit(accessToken, signal));
  if (!response.ok) throw refused(response);

  const reader = response.body?.getReader();
  if (!reader) {
    const blob = await response.blob();
    onProgress?.({ received: blob.size, total: blob.size });
    return blob;
  }

  const total = Number(response.headers.get('Content-Length')) || undefined;
  const parts: BlobPart[] = [];
  let received = 0;
  onProgress?.({ received, total });
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    received += value.byteLength;
    onProgress?.({ received, total });
  }
  return new Blob(parts, { type: response.headers.get('Content-Type') ?? '' });
};

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** How long to wait where the homeserver does not say. */
const RATE_LIMIT_WAIT_MS = 3000;
const MAX_RATE_LIMIT_WAIT_MS = 60_000;

type ActionFailure<T> = { item: T; index: number; error: unknown };

/**
 * Runs an action for each item, one after the other, and answers those that
 * failed. When the homeserver says to slow down, the item is tried again
 * after the wait it asks for, and those that follow keep more than that
 * distance.
 */
export const rateLimitedActions = async <T, R = void>(
  data: T[],
  callback: (item: T, index: number) => Promise<R>,
  options: {
    maxRetryCount?: number;
    stopOnFailure?: boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<ActionFailure<T>[]> => {
  const { maxRetryCount = 5, stopOnFailure = false, sleep = wait } = options;
  const failures: ActionFailure<T>[] = [];
  let pause = 0;

  const perform = async (item: T, index: number, retriesLeft: number): Promise<void> => {
    try {
      await callback(item, index);
    } catch (error) {
      const limited = error instanceof BackendError && error.matrix?.status === 429;
      if (!limited || retriesLeft <= 0) {
        failures.push({ item, index, error });
        return;
      }
      const asked = error.matrix?.retryAfterMs ?? RATE_LIMIT_WAIT_MS;
      pause = Math.min(asked * 1.5, MAX_RATE_LIMIT_WAIT_MS);
      await sleep(Math.min(asked, MAX_RATE_LIMIT_WAIT_MS));
      await perform(item, index, retriesLeft - 1);
    }
  };

  for (let index = 0; index < data.length; index += 1) {
    if (stopOnFailure && failures.length > 0) break;
    // eslint-disable-next-line no-await-in-loop
    if (index > 0 && pause > 0) await sleep(pause);
    // eslint-disable-next-line no-await-in-loop
    await perform(data[index], index, maxRetryCount);
  }
  return failures;
};

/** Whether a room version has what came with `first`: one we do not know is newer. */
const since =
  (first: number) =>
  (version: string): boolean =>
    !(Number(version) < first);

export const knockSupported = since(7);
export const restrictedSupported = since(8);
export const knockRestrictedSupported = since(10);
export const creatorsSupported = since(12);
