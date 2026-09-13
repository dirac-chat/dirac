/* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue, no-void, no-nested-ternary */
import { MatrixClient } from 'matrix-js-sdk';
import type { PackImage } from '../../plugins/custom-emoji/types';
import { packMediaSources, packIsAnimated } from './packMediaSource';
import { inspectAnimatedImageBytes, isPathologicalResolution } from './animatedImage';
import { getPackMedia, putPackMedia, removePackMedia } from '../pack-media-store';
import {
  getCachedMedia,
  cacheMedia,
  buildMediaCacheKey,
  invalidateCachedMedia,
} from '../media-cache';
import { mxcUrlToHttp } from '../matrix';
import { packMediaGeneration } from './packMediaRegistry';
import { validatePackMedia, InvalidPackMediaError, packBlobDimensions } from './validatePackMedia';
import {
  packClientScope,
  PackMediaLoadError,
  PackMediaTooLargeError,
  transferPackMedia,
} from './packMediaTransfer';

const failedSources = new Map<string, { until: number; error: unknown }>();
const diskReads = new Map<string, Promise<Blob | undefined>>();
// Blob identity and the session-scoped source key deduplicate persistence when
// a later consumer makes an already-loaded image eligible for the disk cache.
const persisted = new WeakMap<Blob, Set<string>>();
let failedGeneration = packMediaGeneration();
const animationChecks = new WeakMap<Blob, Promise<boolean>>();
export const packBlobAnimated = (blob: Blob): Promise<boolean> => {
  let check = animationChecks.get(blob);
  if (!check) {
    check = blob
      .arrayBuffer()
      .then((bytes) => inspectAnimatedImageBytes(new Uint8Array(bytes)).animated);
    animationChecks.set(blob, check);
  }
  return check;
};

export type PackDisplayOptions = {
  info?: PackImage['info'];
  size: number;
  animate: boolean;
  authentication: boolean;
  persist: boolean;
  allowNetwork: boolean;
  manual: boolean;
  retry?: boolean;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  onPreview?: (blob: Blob) => void;
  onFailure?: (error: unknown) => void;
};

export const loadPackMediaDisplay = async (
  mx: MatrixClient,
  mxcUrl: string,
  options: PackDisplayOptions
): Promise<Blob | undefined> => {
  const { info, size, animate, authentication, persist, allowNetwork, manual } = options;
  const originalLimit = !manual && info?.size === undefined ? 2 * 1024 * 1024 : Infinity;
  const generation = packMediaGeneration();
  let completed = false;
  const networkController = new AbortController();
  const abort = () => networkController.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const cancelled = () =>
    completed ||
    generation !== packMediaGeneration() ||
    options.signal?.aborted ||
    options.isCancelled?.();
  try {
    if (generation !== failedGeneration) {
      failedSources.clear();
      diskReads.clear();
      failedGeneration = generation;
    }
    const sources = packMediaSources(mxcUrl, info, size, animate).flatMap((source) => {
      let url = mxcUrlToHttp(
        mx,
        source.mxc,
        authentication,
        source.size,
        source.size,
        source.size ? 'scale' : undefined
      );
      if (!url) return [];
      if (source.size) {
        const parsed = new URL(url);
        parsed.searchParams.set('animated', String(animate));
        url = parsed.href;
      }
      return [{ ...source, url, key: buildMediaCacheKey({ url, scope: packClientScope(mx) }) }];
    });
    type Source = typeof sources[number];
    const failureKey = (source: Source) => `${source.key}:${manual ? 'manual' : 'automatic'}`;
    const rememberPersisted = (blob: Blob, source: Source) => {
      const keys = persisted.get(blob) ?? new Set<string>();
      persisted.set(blob, keys);
      keys.add(source.key);
      return keys;
    };
    let preview: Blob | undefined;
    let winner: Blob | undefined;
    let cachedReady!: (blob: Blob) => void;
    const cachedResult = new Promise<Blob>((resolve) => {
      cachedReady = resolve;
    });
    const accept = async (blob: Blob | undefined, source: Source) => {
      if (!blob || cancelled()) return;
      await validatePackMedia(blob);
      const animated = await packBlobAnimated(blob);
      const dimensions = packBlobDimensions(blob);
      if (animated && !manual && isPathologicalResolution(dimensions?.width, dimensions?.height))
        return;
      if (cancelled()) return;
      if (persist && !persisted.get(blob)?.has(source.key)) {
        const keys = rememberPersisted(blob, source);
        void putPackMedia(source.diskKey, blob).then((stored) => {
          if (!stored) keys.delete(source.key);
        });
      }
      if (!animate && animated) return;
      if (animate && packIsAnimated(info) !== false && !animated && !source.original) {
        preview ??= blob;
        options.onPreview?.(blob);
      } else {
        winner ??= blob;
        cachedReady(winner);
        options.onPreview?.(blob);
      }
    };
    const failure = (source: Source, error: unknown) => {
      if (cancelled()) return;
      if (error instanceof PackMediaTooLargeError) {
        failedSources.set(failureKey(source), { until: Date.now() + 300_000, error });
        while (failedSources.size > 512) {
          const oldest = failedSources.keys().next().value;
          if (oldest === undefined) break;
          failedSources.delete(oldest);
        }
        return;
      }
      if (error instanceof InvalidPackMediaError) {
        invalidateCachedMedia(source.key);
        if (persist) void removePackMedia(source.diskKey);
      }
      const status = error instanceof PackMediaLoadError ? error.status : undefined;
      const delay =
        status === 401 || status === 403
          ? Infinity
          : status === 404 || error instanceof InvalidPackMediaError
          ? 300_000
          : Math.max(1000, error instanceof PackMediaLoadError ? error.retryAfter : 0);
      failedSources.set(failureKey(source), { until: Date.now() + delay, error });
      while (failedSources.size > 512) {
        const oldest = failedSources.keys().next().value;
        if (oldest === undefined) break;
        failedSources.delete(oldest);
      }
      options.onFailure?.(error);
    };
    const read = (source: Source) => {
      let pending = diskReads.get(source.key);
      if (!pending) {
        pending = getPackMedia(source.diskKey).then(async (blob) => {
          if (!blob || generation !== packMediaGeneration()) return undefined;
          await validatePackMedia(blob);
          if (generation !== packMediaGeneration()) return undefined;
          rememberPersisted(blob, source);
          cacheMedia('pack', source.key, blob);
          return blob;
        });
        diskReads.set(source.key, pending);
        const done = () => {
          if (diskReads.get(source.key) === pending) diskReads.delete(source.key);
        };
        pending.then(done, done);
      }
      return pending;
    };
    // Check every memory candidate before optional storage or network work.
    for (const source of sources) {
      try {
        await accept(getCachedMedia('pack', source.key), source);
      } catch (error) {
        failure(source, error);
      }
      if (winner) return winner;
    }
    if (persist) {
      let finish!: () => void;
      const available = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const reads = Promise.all(
        sources.map(async (source) => {
          if (getCachedMedia('pack', source.key)) return;
          try {
            const blob = await read(source);
            await accept(blob, source);
            if (winner) finish();
          } catch (error) {
            failure(source, error);
          }
        })
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const diskResults = [reads, available];
      // The head start limits network delay, not cache-only visibility. Storage
      // already bounds unavailable/blocked operations with its own deadline.
      if (allowNetwork)
        diskResults.push(
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 100);
          })
        );
      await Promise.race(diskResults);
      clearTimeout(timer);
      if (winner) return winner;
    }
    for (const source of sources) {
      if (cancelled()) return undefined;
      try {
        const cached = getCachedMedia('pack', source.key);
        if (cached) {
          await accept(cached, source);
          if (winner) return winner;
          continue;
        }
        if (!allowNetwork) continue;
        if (
          source.original &&
          !manual &&
          packIsAnimated(info) !== false &&
          isPathologicalResolution(info?.w, info?.h)
        )
          continue;
        if (
          source.original &&
          !manual &&
          preview &&
          info?.size !== undefined &&
          info.size > 2 * 1024 * 1024
        )
          continue;
        const failed = failedSources.get(failureKey(source));
        if (!options.retry && failed && failed.until > Date.now()) {
          if (!(failed.error instanceof PackMediaTooLargeError)) options.onFailure?.(failed.error);
          continue;
        }
        const blob = await Promise.race([
          cachedResult,
          transferPackMedia(
            source.key,
            source.url,
            authentication ? mx.getAccessToken() : undefined,
            source.original,
            networkController.signal,
            source.original ? originalLimit : Infinity,
            !manual
          ),
        ]);
        if (winner) return winner;
        if (cancelled()) return undefined;
        failedSources.delete(failureKey(source));
        await accept(blob, source);
        if (winner) return winner;
      } catch (error) {
        failure(source, error);
      }
    }
    return cancelled() ? undefined : preview;
  } finally {
    completed = true;
    networkController.abort();
    options.signal?.removeEventListener('abort', abort);
  }
};
