/* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue, no-void, no-nested-ternary */
import { MediaClient, nativeFromPack, nativeKept } from './mediaClient';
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
import { getRegisteredPackMedia, packMediaGeneration } from './packMediaRegistry';
import { validatePackMedia, InvalidPackMediaError, packBlobDimensions } from './validatePackMedia';
import {
  packClientScope,
  PackMediaLoadError,
  PackMediaTooLargeError,
  transferPackMedia,
} from './packMediaTransfer';

type FailedSource = { until: number; error: unknown; failures: number };
const failedSources = new Map<string, FailedSource>();
const MINUTE = 60_000;
// No failure is final: a homeserver refuses or misses a picture for a while
// (it restarts, its session check stumbles, the other server is out of reach)
// and has it later. A refusal is asked about again soon, then ever more
// rarely. A body that is no picture was transferred whole, so it waits longer.
const REFUSED_WAITS = [1000, 3000, 10_000, 30_000, 2 * MINUTE, 5 * MINUTE];
const INVALID_WAITS = [30_000, 5 * MINUTE, 30 * MINUTE, 120 * MINUTE];
export const packSourceWait = (error: unknown, failures: number): number => {
  const step = (waits: number[]) => waits[Math.min(failures, waits.length) - 1];
  if (error instanceof PackMediaTooLargeError) return 5 * MINUTE;
  if (error instanceof InvalidPackMediaError) return step(INVALID_WAITS);
  if (!(error instanceof PackMediaLoadError)) return 1000;
  const wait = [401, 403, 404, 410].includes(error.status ?? 0) ? step(REFUSED_WAITS) : 1000;
  return Math.max(wait, error.retryAfter);
};
/**
 * Forgets the waits of refused and failed requests, as when the device is
 * online again. Bodies that are no pictures or too large keep theirs.
 */
export const forgetPackFailures = () =>
  failedSources.forEach(({ error }, key) => {
    if (!(error instanceof InvalidPackMediaError || error instanceof PackMediaTooLargeError))
      failedSources.delete(key);
  });
// A disk read shared by the loads of one source: `stored` is what the disk
// gave, `checked` the same once it was validated.
type DiskRead = { stored: Promise<Blob | undefined>; checked: Promise<Blob | undefined> };
const diskReads = new Map<string, DiskRead>();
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

// A metadata-less original settles animation in one request, but a slow or
// hung original must not hold the placeholder: after this head start the still
// server thumbnail is fetched in parallel so a preview appears while the
// original continues (and upgrades the preview if it turns out animated).
export const PREVIEW_HEAD_START_MS = 1000;

export type PackDisplayOptions = {
  info?: PackImage['info'];
  size: number;
  animate: boolean;
  authentication: boolean;
  persist: boolean;
  // Largest Blob this consumer may write to disk; unreferenced media stays small.
  persistLimit?: number;
  allowNetwork: boolean;
  manual: boolean;
  retry?: boolean;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  onPreview?: (blob: Blob) => void;
  /** A source failed, or still waits after it did; `until` is when it may be asked again. */
  onFailure?: (error: unknown, until: number) => void;
};

export const loadPackMediaDisplay = async (
  mx: MediaClient,
  mxcUrl: string,
  options: PackDisplayOptions
): Promise<Blob | undefined> => {
  const { info, size, animate, authentication, persist, allowNetwork, manual } = options;
  const unknownAnimation = packIsAnimated(info) === undefined;
  // An original requested first only to settle unknown animation is a bounded
  // probe even when metadata claims a size: a wrong size must not stream an
  // unbounded body on the critical path. Known-large originals keep their
  // existing automatic fallback behavior.
  const probe = unknownAnimation && (info?.size === undefined || info.size <= 2 * 1024 * 1024);
  const originalLimit = !manual && (info?.size === undefined || probe) ? 2 * 1024 * 1024 : Infinity;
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
    const offered = !!getRegisteredPackMedia(mxcUrl);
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
      const key = buildMediaCacheKey({ url, scope: packClientScope(mx) });
      return [{ ...source, url: offered ? nativeFromPack(url) : url, key }];
    });
    type Source = (typeof sources)[number];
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
      if (
        persist &&
        blob.size <= (options.persistLimit ?? Infinity) &&
        !persisted.get(blob)?.has(source.key)
      ) {
        const keys = rememberPersisted(blob, source);
        // A byte-capped consumer is, by construction, one no pack references.
        void putPackMedia(source.diskKey, blob, options.persistLimit !== undefined).then(
          (stored) => {
            if (!stored) keys.delete(source.key);
          }
        );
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
      const failures = (failedSources.get(failureKey(source))?.failures ?? 0) + 1;
      const until = Date.now() + packSourceWait(error, failures);
      failedSources.set(failureKey(source), { until, error, failures });
      while (failedSources.size > 512) {
        const oldest = failedSources.keys().next().value;
        if (oldest === undefined) break;
        failedSources.delete(oldest);
      }
      if (error instanceof PackMediaTooLargeError) return;
      if (error instanceof InvalidPackMediaError) {
        invalidateCachedMedia(source.key);
        if (persist) void removePackMedia(source.diskKey);
      }
      options.onFailure?.(error, until);
    };
    const read = (source: Source) => {
      let pending = diskReads.get(source.key);
      if (!pending) {
        const stored = getPackMedia(source.diskKey);
        const checked = stored.then(async (blob) => {
          if (!blob || generation !== packMediaGeneration()) return undefined;
          await validatePackMedia(blob);
          if (generation !== packMediaGeneration()) return undefined;
          rememberPersisted(blob, source);
          cacheMedia('pack', source.key, blob);
          return blob;
        });
        const shared: DiskRead = { stored, checked };
        pending = shared;
        diskReads.set(source.key, shared);
        const done = () => {
          if (diskReads.get(source.key) === shared) diskReads.delete(source.key);
        };
        checked.then(done, done);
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
      // A picture the disk gave is being checked: the network waits for the
      // check, which a busy device (a drawer of pictures opening at once) can
      // keep past the head start, instead of fetching the picture again.
      let checking = 0;
      let headStartOver = false;
      let endHeadStart: (() => void) | undefined;
      const reads = Promise.all(
        sources.map(async (source) => {
          if (getCachedMedia('pack', source.key)) return;
          let found = false;
          try {
            const { stored, checked } = read(source);
            void stored.then(
              (blob) => {
                if (blob && !found) {
                  found = true;
                  checking += 1;
                }
              },
              () => undefined
            );
            const blob = await checked;
            await accept(blob, source);
            if (winner) finish();
          } catch (error) {
            failure(source, error);
          } finally {
            if (found) checking -= 1;
            found = true;
            if (headStartOver && checking === 0) endHeadStart?.();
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
            endHeadStart = resolve;
            timer = setTimeout(() => {
              headStartOver = true;
              if (checking === 0) resolve();
            }, 100);
          })
        );
      await Promise.race(diskResults);
      clearTimeout(timer);
      if (winner) return winner;
    }
    const token = authentication ? mx.getAccessToken() : undefined;
    const previewFallback = async (source: Source) => {
      if (cancelled() || winner || preview) return;
      const failed = failedSources.get(failureKey(source));
      if (!options.retry && failed && failed.until > Date.now()) return;
      try {
        const blob = await transferPackMedia(
          source.key,
          source.url,
          token,
          false,
          networkController.signal,
          Infinity,
          !manual
        );
        if (cancelled() || winner) return;
        failedSources.delete(failureKey(source));
        await accept(blob, source);
      } catch (error) {
        failure(source, error);
      }
    };
    for (const source of sources) {
      if (cancelled()) return undefined;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const cached = getCachedMedia('pack', source.key);
        if (cached) {
          await accept(cached, source);
          if (winner) return winner;
          continue;
        }
        if (!allowNetwork) {
          // What the apps' backend keeps of it costs no request: what was
          // shown once stays, also after a restart and an update.
          const kept = nativeKept(source.url);
          if (!kept) continue;
          const blob = await transferPackMedia(
            source.key,
            kept,
            undefined,
            source.original,
            networkController.signal,
            source.original ? originalLimit : Infinity,
            true,
            true
          ).catch(() => undefined);
          await accept(blob, source);
          if (winner) return winner;
          continue;
        }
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
          if (!(failed.error instanceof PackMediaTooLargeError))
            options.onFailure?.(failed.error, failed.until);
          continue;
        }
        const index = sources.indexOf(source);
        const fallback =
          source.original && !manual && unknownAnimation
            ? sources.find((candidate, i) => i > index && !candidate.original)
            : undefined;
        if (fallback)
          fallbackTimer = setTimeout(() => {
            void previewFallback(fallback);
          }, PREVIEW_HEAD_START_MS);
        const blob = await Promise.race([
          cachedResult,
          transferPackMedia(
            source.key,
            source.url,
            token,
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
      } finally {
        clearTimeout(fallbackTimer);
      }
    }
    return cancelled() ? undefined : preview;
  } finally {
    completed = true;
    networkController.abort();
    options.signal?.removeEventListener('abort', abort);
  }
};
