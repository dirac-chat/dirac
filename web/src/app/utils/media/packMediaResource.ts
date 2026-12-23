/* eslint-disable no-param-reassign, no-use-before-define */
import { receivedImage } from './receivedMedia';
import type { MediaClient } from './mediaClient';
import {
  forgetPackFailures,
  loadPackMediaDisplay,
  packBlobAnimated,
  PackDisplayOptions,
} from './loadPackMediaDisplay';
import { packClientScope, PackMediaLoadError } from './packMediaTransfer';
import { packIsAnimated } from './packMediaSource';
import { isPathologicalResolution } from './animatedImage';
import { packMediaGeneration, subscribePackMedia } from './packMediaRegistry';
import {
  InvalidPackMediaError,
  validatePackMedia,
  packBlobDimensions,
  invalidatePackBlob,
} from './validatePackMedia';

export type PackResourceSnapshot = {
  src?: string;
  poster?: string;
  animated?: boolean;
  oversized?: boolean;
  error: boolean;
};
const EMPTY: PackResourceSnapshot = { error: false };
type Demand = {
  mx: MediaClient;
  mxc: string;
  options: PackDisplayOptions;
  near: boolean;
  visible: boolean;
};
type Resource = {
  snapshot: PackResourceSnapshot;
  listeners: Set<() => void>;
  demands: Map<symbol, Demand>;
  urls: Set<string>;
  usedUrls: Map<symbol, Set<string>>;
  blob?: Blob;
  bytes: number;
  decodedFrameBytes: number;
  touched: number;
  signature?: string;
  controller?: AbortController;
  running?: Promise<void>;
  failures: number;
  retryAt: number;
  retry?: ReturnType<typeof setTimeout>;
  version: number;
  queued: boolean;
};
const resources = new Map<string, Resource>();
const MAX_PIXELS_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 1024;
// Nearby-but-offscreen preparation runs this many loads at once. Each slot is
// held for a whole transfer, so a small cap left scrolled-to content cold.
const MAX_SPECULATIVE = 16;
let generation = packMediaGeneration();
let speculative = 0;
const queue = new Set<Resource>();
const online = () => typeof navigator === 'undefined' || navigator.onLine;
const foreground = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
export const packResourceKey = (
  mx: MediaClient,
  mxc: string | undefined,
  size: number,
  auth: boolean
) => JSON.stringify([packClientScope(mx), mxc, size, auth]);
const ensure = (key: string) => {
  let entry = resources.get(key);
  if (!entry) {
    entry = {
      snapshot: EMPTY,
      listeners: new Set(),
      demands: new Map(),
      urls: new Set(),
      usedUrls: new Map(),
      bytes: 0,
      decodedFrameBytes: 0,
      touched: Date.now(),
      failures: 0,
      retryAt: 0,
      version: 0,
      queued: false,
    };
    resources.set(key, entry);
  }
  return entry;
};
const emit = (entry: Resource, snapshot: PackResourceSnapshot) => {
  entry.snapshot = snapshot;
  entry.listeners.forEach((listener) => listener());
};
const collectUrls = (entry: Resource) => {
  const retained = new Set([entry.snapshot.src, entry.snapshot.poster]);
  entry.usedUrls.forEach((urls) => urls.forEach((url) => retained.add(url)));
  entry.urls.forEach((url) => {
    if (!retained.has(url)) {
      URL.revokeObjectURL(url);
      entry.urls.delete(url);
    }
  });
};
const dispose = (entry: Resource) => {
  entry.version += 1;
  entry.controller?.abort();
  clearTimeout(entry.retry);
  queue.delete(entry);
  entry.bytes = 0;
  entry.decodedFrameBytes = 0;
  entry.blob = undefined;
  entry.signature = undefined;
  emit(entry, EMPTY);
  collectUrls(entry);
};
const prune = () => {
  let bytes = 0;
  let count = 0;
  resources.forEach((entry) => {
    bytes += entry.bytes;
    if (entry.snapshot.src) count += 1;
  });
  const candidates = Array.from(resources.entries()).sort((a, b) => a[1].touched - b[1].touched);
  candidates.forEach(([key, entry]) => {
    if (Array.from(entry.demands.values()).some((demand) => demand.visible || demand.near)) return;
    if (
      bytes > MAX_PIXELS_BYTES ||
      count > MAX_ENTRIES ||
      (!entry.listeners.size && !entry.snapshot.src)
    ) {
      bytes -= entry.bytes;
      if (entry.snapshot.src) count -= 1;
      dispose(entry);
      if (!entry.listeners.size) resources.delete(key);
    }
  });
};

// A board that closes lets go of all its pictures at once: looked through once
// for all of them, and not once for each.
let pruneScheduled = false;
const pruneSoon = () => {
  if (pruneScheduled) return;
  pruneScheduled = true;
  queueMicrotask(() => {
    pruneScheduled = false;
    prune();
  });
};

// Prepare a small still frame once. The original animation is never re-encoded.
const poster = async (blob: Blob, size: number): Promise<Blob> => {
  const image = new Image();
  const url = URL.createObjectURL(blob);
  const canvas = document.createElement('canvas');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        image.src = url;
        await image.decode();
        const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Poster canvas unavailable');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (value) => (value ? resolve(value) : reject(new Error('Poster unavailable'))),
            'image/png'
          );
        });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Poster preparation timed out')), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
};
// Retention keeps a display-sized still instead of a full-resolution decode.
// The reduction is deferred and serialized so it never delays a first paint
// or competes with other images' critical path; a stale result is dropped.
let reductions = Promise.resolve();
let reducing = 0;
const reduce = (entry: Resource, blob: Blob, size: number, version: number) => {
  reducing += 1;
  reductions = reductions
    .then(async () => {
      await new Promise<void>((resolve) => {
        if (typeof requestIdleCallback === 'function')
          requestIdleCallback(() => resolve(), { timeout: 2000 });
        else setTimeout(resolve, 0);
      });
      const stale = () => version !== entry.version || entry.blob !== blob || !entry.snapshot.src;
      if (stale()) return;
      try {
        const still = await poster(blob, size);
        await validatePackMedia(still);
        if (stale()) return;
        const url = URL.createObjectURL(still);
        entry.urls.add(url);
        // Release the oversized original blob once the display-sized still is
        // published so it no longer pins full-resolution bytes in memory.
        entry.blob = still;
        entry.bytes = size * size * 4 + still.size;
        emit(entry, { ...entry.snapshot, src: url, poster: url });
        collectUrls(entry);
        prune();
      } catch {
        /* Keep the full-resolution display if it cannot be reduced. */
      }
    })
    .finally(() => {
      reducing -= 1;
    });
};
const publish = async (entry: Resource, blob: Blob, size: number, version: number) => {
  if (entry.blob === blob) return;
  const animated = await packBlobAnimated(blob);
  if (version !== entry.version || (entry.snapshot.animated && !animated)) return;
  // A still original arriving behind a display-sized still preview adds nothing
  // visible; keep the preview rather than decode and re-encode. An undersized
  // preview (a pack-authored thumbnail without dimensions) is still replaced.
  if (!animated && entry.snapshot.src && entry.snapshot.animated === false) {
    const shown = entry.blob && packBlobDimensions(entry.blob);
    if (shown && Math.max(shown.width, shown.height) >= size) return;
  }
  const dimensions = packBlobDimensions(blob);
  const reducible =
    !animated && !!dimensions && Math.max(dimensions.width, dimensions.height) > size;
  const display = await receivedImage(blob);
  if (version !== entry.version) return;
  entry.blob = blob;
  const src = URL.createObjectURL(display);
  entry.urls.add(src);
  const decodedBytes = dimensions ? dimensions.width * dimensions.height * 4 : size * size * 4;
  // Offscreen consumers retain encoded bytes and a small poster, not an <img>
  // playing the full animation. Keep that retention budget distinct from the
  // native frame estimate for consumers actually displaying the animation.
  entry.bytes = Math.max(entry.bytes, size * size * 4 + blob.size);
  entry.decodedFrameBytes = animated ? decodedBytes : 0;
  const oldPoster = entry.snapshot.poster;
  emit(entry, {
    src,
    animated,
    poster: animated ? oldPoster : src,
    error: false,
    oversized: animated && isPathologicalResolution(dimensions?.width, dimensions?.height),
  });
  if (animated && !oldPoster) {
    try {
      const still = await poster(blob, size);
      await validatePackMedia(still);
      if (version !== entry.version) return;
      const stillUrl = URL.createObjectURL(still);
      entry.urls.add(stillUrl);
      emit(entry, { ...entry.snapshot, poster: stillUrl });
    } catch {
      /* Keep the usable animation if a poster cannot be prepared. */
    }
  } else if (reducible) reduce(entry, blob, size, version);
  prune();
};
const visible = (entry: Resource) => Array.from(entry.demands.values()).some((d) => d.visible);
const scheduleRetry = (entry: Resource) => {
  clearTimeout(entry.retry);
  // Also while the browser says it is offline, which can be wrong (see `drive`).
  if (!visible(entry) || !foreground()) return;
  entry.retry = setTimeout(() => {
    entry.signature = undefined;
    drive(entry);
  }, Math.max(0, entry.retryAt - Date.now()));
};
const pump = () => {
  if (!foreground()) return;
  Array.from(queue).forEach((entry) => {
    if (speculative >= MAX_SPECULATIVE) return;
    queue.delete(entry);
    entry.queued = false;
    drive(entry);
  });
};
const drive = (entry: Resource) => {
  const demands = Array.from(entry.demands.values()).filter((d) => d.near || d.visible);
  if (!demands.length || !foreground()) {
    clearTimeout(entry.retry);
    queue.delete(entry);
    entry.queued = false;
    // Allow an already-started load to finish into the cache while some mounted
    // consumer remains. Unmounting every consumer releases the transfer.
    if (!entry.demands.size) entry.controller?.abort();
    return;
  }
  const eligible = demands.filter((d) => d.options.allowNetwork);
  const demand =
    eligible.find((d) => d.options.manual) ??
    eligible.find((d) => d.options.animate) ??
    eligible[0] ??
    demands[0];
  const persisting = demands.filter((d) => d.options.persist);
  const persistLimit = persisting.reduce(
    (limit, d) => Math.max(limit, d.options.persistLimit ?? Infinity),
    0
  );
  const options = {
    ...demand.options,
    persist: persisting.length > 0,
    persistLimit: Number.isFinite(persistLimit) ? persistLimit : undefined,
    // Not held back while the browser says it is offline: it can say so
    // with the homeserver in reach (a homeserver on the local network, a
    // machine without a default route), as every other picture loads then.
    // A failed load is tried again once it says it is online.
    allowNetwork: !!eligible.length,
  };
  const signature = JSON.stringify([
    options.info,
    options.animate,
    options.manual,
    options.allowNetwork,
    options.persist,
    options.persistLimit ?? null,
  ]);
  if (entry.running) return;
  if (entry.signature === signature) {
    if (entry.snapshot.error) scheduleRetry(entry);
    return;
  }
  if (Date.now() < entry.retryAt && !options.retry) {
    scheduleRetry(entry);
    return;
  }
  if (!visible(entry) && speculative >= MAX_SPECULATIVE) {
    queue.add(entry);
    entry.queued = true;
    return;
  }
  queue.delete(entry);
  entry.queued = false;
  const background = !visible(entry);
  if (background) speculative += 1;
  entry.signature = signature;
  const controller = new AbortController();
  entry.controller = controller;
  const { version } = entry;
  const failures: unknown[] = [];
  let sourceReady = Infinity;
  let publications = Promise.resolve();
  const preview = (blob: Blob) => {
    publications = publications.then(() => publish(entry, blob, options.size, version));
  };
  entry.running = (async () => {
    const blob = await loadPackMediaDisplay(demand.mx, demand.mxc, {
      ...options,
      signal: controller.signal,
      // A policy/visibility refresh must not replace an already-ready original
      // with its provisional thumbnail, then install the same original again.
      onPreview: (value) => {
        if (!entry.blob) preview(value);
      },
      onFailure: (error, until) => {
        failures.push(error);
        sourceReady = Math.min(sourceReady, until);
      },
    });
    if (blob) preview(blob);
    await publications;
    if (version !== entry.version || controller.signal.aborted) return;
    const upgradeFailed =
      blob &&
      options.animate &&
      packIsAnimated(options.info) !== false &&
      !entry.snapshot.animated &&
      failures.some(
        (error) =>
          !(error instanceof InvalidPackMediaError) &&
          !(error instanceof PackMediaLoadError && [401, 403, 404, 410].includes(error.status ?? 0))
      );
    if ((!blob || upgradeFailed) && options.allowNetwork) {
      entry.failures += 1;
      const serverDelay = Math.max(
        0,
        ...failures.map((error) => (error instanceof PackMediaLoadError ? error.retryAfter : 0))
      );
      const delay = [1000, 3000, 10_000][entry.failures - 1] ?? 30_000;
      // Never final, only not before one of the sources may be asked again.
      entry.retryAt = Math.max(
        Date.now() + Math.max(serverDelay, delay + Math.random() * 250),
        Number.isFinite(sourceReady) ? sourceReady : 0
      );
      emit(entry, { ...entry.snapshot, error: true });
      scheduleRetry(entry);
    } else if (blob) {
      entry.failures = 0;
      entry.retryAt = 0;
      // A success must clear an error left by an earlier failed attempt, or the
      // entry keeps re-driving cheap reloads on every demand change.
      if (entry.snapshot.error && entry.snapshot.src)
        emit(entry, { ...entry.snapshot, error: false });
    }
  })()
    .catch(() => {
      if (version !== entry.version || controller.signal.aborted) return;
      entry.retryAt = Date.now() + 3000;
      emit(entry, { ...entry.snapshot, error: true });
      scheduleRetry(entry);
    })
    .finally(() => {
      entry.running = undefined;
      if (background) speculative -= 1;
      // A network/policy change that arrived during this load must be observed.
      if (version === entry.version) {
        // Last-consumer cancellation is not a failure. A remount that arrived
        // during cancellation must start immediately without retry backoff.
        if (controller.signal.aborted) entry.signature = undefined;
        drive(entry);
      }
      pump();
      prune();
    });
};

export const getPackResource = (key: string) => resources.get(key)?.snapshot ?? EMPTY;
// React effects acknowledge the URLs used by committed DOM. Replaced resources
// remain valid until every consumer has committed its replacement or unmounted.
export const retainPackUrls = (key: string, token: symbol, urls: Array<string | undefined>) => {
  const entry = ensure(key);
  entry.usedUrls.set(token, new Set(urls.filter((url): url is string => !!url)));
  collectUrls(entry);
  return () => {
    entry.usedUrls.delete(token);
    collectUrls(entry);
  };
};
export const subscribePackResource = (key: string, listener: () => void) => {
  const entry = ensure(key);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    pruneSoon();
  };
};
export const demandPackResource = (key: string, token: symbol, demand: Demand) => {
  const entry = ensure(key);
  entry.demands.set(token, demand);
  entry.touched = Date.now();
  drive(entry);
  return () => {
    entry.demands.delete(token);
    drive(entry);
    pruneSoon();
  };
};
export const retryPackResource = (key: string, brokenSrc?: string) => {
  const entry = resources.get(key);
  if (!entry) return;
  if (brokenSrc === entry.snapshot.src) {
    if (entry.blob) invalidatePackBlob(entry.blob);
    entry.blob = undefined;
    emit(entry, {
      poster: entry.snapshot.poster === brokenSrc ? undefined : entry.snapshot.poster,
      error: true,
    });
  }
  entry.signature = undefined;
  entry.retryAt = 0;
  drive(entry);
};
export const packResourceStats = () => ({
  entries: resources.size,
  ready: Array.from(resources.values()).filter((entry) => entry.snapshot.poster).length,
  running: Array.from(resources.values()).filter((entry) => entry.running).length,
  urls: Array.from(resources.values()).reduce((sum, entry) => sum + entry.urls.size, 0),
  bytes: Array.from(resources.values()).reduce((sum, entry) => sum + entry.bytes, 0),
  decodedFrameBytes: Array.from(resources.values()).reduce(
    (sum, entry) =>
      sum +
      (Array.from(entry.demands.values()).some(
        (demand) =>
          demand.visible &&
          demand.options.animate &&
          (!entry.snapshot.oversized || demand.options.manual)
      )
        ? entry.decodedFrameBytes
        : 0),
    0
  ),
  queued: queue.size,
  speculative,
  reducing,
});
subscribePackMedia(() => {
  if (generation === packMediaGeneration()) return;
  generation = packMediaGeneration();
  resources.forEach(dispose);
  resources.forEach((entry, key) => {
    if (!entry.listeners.size) resources.delete(key);
  });
});
if (typeof window !== 'undefined') {
  const resume = () => {
    if (online() && foreground()) forgetPackFailures();
    resources.forEach((entry) => {
      if (online() && foreground()) {
        entry.retryAt = 0;
        entry.signature = undefined;
      }
      drive(entry);
    });
  };
  window.addEventListener('online', resume);
  window.addEventListener('offline', resume);
  document.addEventListener('visibilitychange', resume);
}
