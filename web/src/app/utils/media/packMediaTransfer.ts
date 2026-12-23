/* eslint-disable no-use-before-define, no-nested-ternary, no-await-in-loop, max-classes-per-file */
import { fetchNative, MediaClient } from './mediaClient';
import { abortWhenStill } from './mediaPatience';
import { cacheMedia, getCachedMedia } from '../media-cache';
import { packMediaGeneration, subscribePackMedia } from './packMediaRegistry';
import { PackMediaTooLargeError, validatePackMedia, packBlobDimensions } from './validatePackMedia';
import { inspectAnimatedImageBytes, isPathologicalResolution } from './animatedImage';

export class PackMediaLoadError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfter = 0) {
    super(message);
  }
}
export { PackMediaTooLargeError };

// Metadata is absent from reactions and many inline emoji. Bound automatic
// original probes by bytes received, including servers without Content-Length.
export const readPackMediaBody = async (
  response: Response,
  maxBytes: number,
  moved?: () => void
): Promise<Blob> => {
  if (Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel();
    throw new PackMediaTooLargeError('Original exceeds automatic preview budget');
  }
  if (!response.body) return new Blob();
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      moved?.();
      size += value.byteLength;
      if (size > maxBytes)
        throw new PackMediaTooLargeError('Original exceeds automatic preview budget');
      chunks.push(value);
    }
    return new Blob(chunks, { type: response.headers.get('Content-Type') ?? '' });
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
};
const clients = new WeakMap<MediaClient, number>();
let nextClient = 0;
export const packClientScope = (mx: MediaClient) => {
  if (!clients.has(mx)) {
    nextClient += 1;
    clients.set(mx, nextClient);
  }
  return `${clients.get(mx)}:${packMediaGeneration()}`;
};
type Transfer = { controller: AbortController; promise: Promise<Blob>; users: number };
const transfers = new Map<string, Transfer>();
let generation = packMediaGeneration();
subscribePackMedia(() => {
  if (generation === packMediaGeneration()) return;
  generation = packMediaGeneration();
  transfers.forEach((entry) => entry.controller.abort());
  transfers.clear();
});
export const transferPackMedia = (
  key: string,
  url: string,
  token: string | undefined | null,
  original: boolean,
  signal?: AbortSignal,
  maxBytes = Infinity,
  automatic = false,
  // Asks only for what the apps' backend keeps: no answer for a request that
  // may go to the homeserver.
  keptOnly = false
): Promise<Blob> => {
  if (signal?.aborted) return Promise.reject(new DOMException('Canceled', 'AbortError'));
  // A bounded automatic probe must not cancel/fail an explicit full preview.
  const transferKey = JSON.stringify([key, maxBytes, automatic, keptOnly]);
  let entry = transfers.get(transferKey);
  if (entry?.controller.signal.aborted) {
    return entry.promise
      .catch(() => undefined)
      .then(() =>
        transferPackMedia(key, url, token, original, signal, maxBytes, automatic, keptOnly)
      );
  }
  if (!entry) {
    const controller = new AbortController();
    const still = abortWhenStill(controller, url, original ? 30_000 : 15_000);
    const promise = (async () => {
      const cached = getCachedMedia('pack', key);
      if (cached) return cached;
      const response = await fetchNative(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
      });
      if (!response.ok) {
        const retry = response.headers.get('Retry-After');
        const seconds = Number(retry);
        const retryAfter = retry
          ? Number.isFinite(seconds)
            ? seconds * 1000
            : Math.max(0, Date.parse(retry) - Date.now())
          : 0;
        throw new PackMediaLoadError(
          `Pack media request failed (${response.status})`,
          response.status,
          retryAfter
        );
      }
      const blob = await readPackMediaBody(response, maxBytes, still.moved);
      controller.signal.throwIfAborted();
      let animated = false;
      if (automatic) {
        const inspection = inspectAnimatedImageBytes(new Uint8Array(await blob.arrayBuffer()));
        animated = inspection.animated;
        if (inspection.animated && inspection.pathologicallyLarge)
          throw new PackMediaTooLargeError('Animation exceeds automatic resolution budget');
      }
      await validatePackMedia(blob);
      controller.signal.throwIfAborted();
      // Some containers (such as AVIF) obtain dimensions from native decoding.
      const dimensions = packBlobDimensions(blob);
      if (automatic && animated && isPathologicalResolution(dimensions?.width, dimensions?.height))
        throw new PackMediaTooLargeError('Image exceeds automatic resolution budget');
      cacheMedia('pack', key, blob);
      return blob;
    })();
    entry = { controller, promise, users: 0 };
    const current = entry;
    transfers.set(transferKey, entry);
    const finish = () => {
      still.end();
      if (transfers.get(transferKey) === current) transfers.delete(transferKey);
    };
    promise.then(finish, finish);
  }
  const current = entry;
  current.users += 1;
  return new Promise<Blob>((resolve, reject) => {
    let finished = false;
    const finish = (blob?: Blob, error?: unknown) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      current.users -= 1;
      if (!current.users && transfers.get(transferKey) === current) current.controller.abort();
      if (blob) resolve(blob);
      else reject(error);
    };
    const abort = () => finish(undefined, new DOMException('Canceled', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    current.promise.then(
      (blob) => finish(blob),
      (error) => finish(undefined, error)
    );
  });
};
