/* eslint-disable no-use-before-define, no-nested-ternary */
import { MatrixClient } from 'matrix-js-sdk';
import { loadCachedMedia } from '../media-cache';
import { packMediaGeneration, subscribePackMedia } from './packMediaRegistry';
import { validatePackMedia } from './validatePackMedia';

export class PackMediaLoadError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfter = 0) {
    super(message);
  }
}
const clients = new WeakMap<MatrixClient, number>();
let nextClient = 0;
export const packClientScope = (mx: MatrixClient) => {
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
  signal?: AbortSignal
): Promise<Blob> => {
  if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
  let entry = transfers.get(key);
  if (entry?.controller.signal.aborted) {
    return entry.promise
      .catch(() => undefined)
      .then(() => transferPackMedia(key, url, token, original, signal));
  }
  if (!entry) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), original ? 30_000 : 5_000);
    const promise = loadCachedMedia('pack', key, async () => {
      const response = await fetch(url, {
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
      const blob = await response.blob();
      controller.signal.throwIfAborted();
      await validatePackMedia(blob);
      controller.signal.throwIfAborted();
      return blob;
    });
    entry = { controller, promise, users: 0 };
    const current = entry;
    transfers.set(key, entry);
    const finish = () => {
      clearTimeout(timer);
      if (transfers.get(key) === current) transfers.delete(key);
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
      if (!current.users && transfers.get(key) === current) current.controller.abort();
      if (blob) resolve(blob);
      else reject(error);
    };
    const abort = () => finish(undefined, new DOMException('Cancelled', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    current.promise.then(
      (blob) => finish(blob),
      (error) => finish(undefined, error)
    );
  });
};
