import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMatrixClient } from './useMatrixClient';
import { useMediaAuthentication } from './useMediaAuthentication';
import { downloadMedia, mxcUrlToHttp } from '../utils/matrix';
import { buildMediaCacheKey, loadCachedMedia } from '../utils/media-cache';

export type UseCachedMediaSrcOptions = {
  mimeType?: string;
  /**
   * Skip the viewport-intersection gate described on `ref` below and start
   * the authenticated fetch as soon as `mxcUrl` resolves, like this hook
   * behaved before that gate existed. For call sites that are never mounted
   * in bulk off-screen — e.g. the emoji-board sidebar's per-pack avatar
   * icons, at most a couple dozen and always visible, unlike the hundreds
   * of items a single open pack can mount — gating would only add a
   * needless extra render with nothing to solve, and (for that particular
   * call site) the `<img>` it would need to observe isn't even mounted
   * until `src` already has a value, since it's rendered conditionally.
   */
  eager?: boolean;
};

export type UseCachedMediaSrcResult = {
  src: string | undefined;
  error: boolean;
  /**
   * Attach to the element that will display `src` (typically the `<img>`
   * itself). The authenticated fetch is deferred until this element
   * intersects the viewport (see ROOT_MARGIN below), so mounting hundreds of
   * off-screen items at once (e.g. opening the emoji/sticker board on a
   * large pack, which virtualizes by group and renders every item of every
   * visible group) doesn't fire hundreds of authenticated fetches at once for
   * items nowhere near the viewport. Not required for unauthenticated media:
   * no JS-driven fetch happens for it, so it's already gated by the
   * browser's own handling of `loading="lazy"` on the `<img>`.
   */
  ref: (element: Element | null) => void;
};

type ResolvedObjectUrl = {
  key: string;
  src: string;
};

/**
 * Pure selection logic pulled out of the hook so it can be unit tested
 * without a MatrixClient or DOM: given the resolved http URL, whether
 * authentication is required, whether the cached fetch errored, and (if any)
 * the last successfully resolved object URL, decide what `src` to hand the
 * caller.
 *
 * - No mxc URL yet -> no src.
 * - Unauthenticated media never needs a fetch -> the plain http URL.
 * - A failed fetch degrades to the plain http URL (today's uncached
 *   behavior) rather than a broken image.
 * - Authenticated media with no error shows the cached object URL once it
 *   matches the current httpUrl, otherwise nothing yet (still loading, not
 *   yet in view, or a stale object URL from a previous mxc URL).
 */
export const selectCachedMediaSrc = ({
  httpUrl,
  useAuthentication,
  error,
  resolved,
}: {
  httpUrl: string | undefined;
  useAuthentication: boolean;
  error: boolean;
  resolved?: ResolvedObjectUrl;
}): string | undefined => {
  if (!httpUrl) return undefined;
  if (!useAuthentication) return httpUrl;
  if (error) return httpUrl;
  if (resolved?.key === httpUrl) return resolved.src;
  return undefined;
};

export type IntersectionSubscriber = (isIntersecting: boolean) => void;

type ObserverEntry = {
  observer: IntersectionObserver;
  subscribers: Map<Element, IntersectionSubscriber>;
};

// Vertical-only margin: start loading an item ~600px before it scrolls into
// view, but don't bother expanding the horizontal edges (the board scrolls
// vertically). Wide enough that, combined with the browser's own connection
// scheduling (see ../utils/media-cache), items are typically already loaded
// by the time they scroll into view.
const ROOT_MARGIN = '600px 0px';

// One IntersectionObserver per root, shared by every subscriber that asks
// for that root, rather than one observer per `<img>`. The emoji/sticker
// board alone can mount hundreds of items at once (see
// UseCachedMediaSrcResult['ref'] above), so 300 separate observers would be
// wasteful; a single shared observer per root costs the same to run as one
// but serves every subscriber.
const rootRegistry = new Map<Element | null, ObserverEntry>();

const getObserverEntry = (root: Element | null): ObserverEntry => {
  const existing = rootRegistry.get(root);
  if (existing) return existing;

  const subscribers = new Map<Element, IntersectionSubscriber>();
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        subscribers.get(entry.target)?.(entry.isIntersecting);
      });
    },
    { root, rootMargin: ROOT_MARGIN }
  );
  const entry: ObserverEntry = { observer, subscribers };
  rootRegistry.set(root, entry);
  return entry;
};

/**
 * Subscribe `target` for intersection updates against `root` (`null` means
 * the viewport), sharing one IntersectionObserver per root across every
 * caller (see rootRegistry above). Returns an unsubscribe function that
 * stops observing `target`; once `root`'s registry has no subscribers left,
 * the observer is disconnected and dropped so it (and its root registry
 * entry) can be garbage collected rather than accumulating forever.
 *
 * Exported for unit testing the subscribe/unsubscribe bookkeeping against a
 * fake IntersectionObserver; production callers should go through
 * `useCachedMediaSrc`'s returned `ref` instead of calling this directly.
 */
export const observeIntersection = (
  root: Element | null,
  target: Element,
  callback: IntersectionSubscriber
): (() => void) => {
  // No IntersectionObserver (very old WebView, tests): load eagerly rather
  // than never.
  if (typeof IntersectionObserver === 'undefined') {
    callback(true);
    return () => undefined;
  }
  const entry = getObserverEntry(root);
  entry.subscribers.set(target, callback);
  entry.observer.observe(target);

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    entry.observer.unobserve(target);
    entry.subscribers.delete(target);
    if (entry.subscribers.size === 0) {
      entry.observer.disconnect();
      // Only drop the registry entry if it's still the one we created —
      // a concurrent unsubscribe-then-resubscribe on the same root could
      // otherwise delete a newer entry out from under its own subscribers.
      if (rootRegistry.get(root) === entry) rootRegistry.delete(root);
    }
  };
};

/**
 * Resolves an mxc URL to a displayable `src`, backed by the shared
 * media-cache LRU (see ../utils/media-cache) so the same mxc URL is only
 * ever fetched once regardless of how many components render it or how many
 * times they mount/unmount (e.g. the emoji/sticker board, which is unmounted
 * on close and remounted on every open).
 *
 * For unauthenticated media, `mxcUrlToHttp` alone is enough and no fetch
 * happens. For authenticated media, the bytes are downloaded through
 * `loadCachedMedia` (coalesced by cache key with every other caller asking
 * for the same URL) once the element attached via the returned `ref`
 * intersects the viewport (see `ref` above), and exposed as
 * an object URL, which is revoked when the component unmounts, the mxc URL
 * changes to a different one, or is cleared entirely. A fetch failure falls
 * back to the plain http URL rather than leaving a broken image.
 */
export const useCachedMediaSrc = (
  mxcUrl: string | undefined,
  opts?: UseCachedMediaSrcOptions
): UseCachedMediaSrcResult => {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const mimeType = opts?.mimeType;
  const eager = opts?.eager ?? false;

  const httpUrl = useMemo(
    () => (mxcUrl ? mxcUrlToHttp(mx, mxcUrl, useAuthentication) ?? undefined : undefined),
    [mx, mxcUrl, useAuthentication]
  );

  const [resolved, setResolved] = useState<ResolvedObjectUrl>();
  const [error, setError] = useState(false);
  const [intersecting, setIntersecting] = useState(eager);

  const unsubscribeRef = useRef<(() => void) | null>(null);
  const ref = useCallback(
    (element: Element | null) => {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      if (!element || eager) return;

      unsubscribeRef.current = observeIntersection(null, element, (isIntersecting) => {
        if (!isIntersecting) return;
        // Once it has intersected, stop watching: we never want to unload
        // (the whole point is to keep the loaded object URL even if the
        // item scrolls back out of view), so there's nothing further to
        // observe.
        unsubscribeRef.current?.();
        unsubscribeRef.current = null;
        setIntersecting(true);
      });
    },
    [eager]
  );

  useEffect(() => {
    setError(false);

    if (!httpUrl) {
      // Symmetric with the unmount/replace cleanup below: dropping the mxc
      // URL while still mounted should revoke any object URL we were
      // holding rather than leaking it until unmount.
      setResolved(undefined);
      return undefined;
    }

    if (!useAuthentication || !intersecting) return undefined;

    let cancelled = false;
    // Pack images carry no mimeType, so this intentionally does not coalesce
    // with a timeline render of the same file (which does pass one) — see
    // buildMediaCacheKey's `mimeType` field.
    const cacheKey = buildMediaCacheKey({ url: httpUrl, mimeType });

    loadCachedMedia(cacheKey, () => downloadMedia(httpUrl, mx.getAccessToken()))
      .then((blob) => {
        if (cancelled) return;
        const objectUrl = URL.createObjectURL(blob);
        setResolved({ key: httpUrl, src: objectUrl });
      })
      .catch(() => {
        if (cancelled) return;
        setError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [httpUrl, useAuthentication, mimeType, mx, intersecting]);

  // Revoke the previous object URL whenever a new one replaces it (including
  // being cleared to undefined above), and revoke the last one on final
  // unmount. Keyed on `resolved` (mirroring ImageContent's own cleanup)
  // rather than a mount-once effect: an effect cleanup always runs with the
  // value from the render that scheduled it, so this reliably revokes the
  // *latest* object URL whenever it stops being current. A mount-once
  // cleanup that reads state via a functional setState updater would not:
  // React only invokes that updater during a future render of this fiber,
  // which an unmounted fiber never gets, so the revoke would silently never
  // happen.
  useEffect(
    () => () => {
      if (resolved) URL.revokeObjectURL(resolved.src);
    },
    [resolved]
  );

  const src = useMemo(
    () => selectCachedMediaSrc({ httpUrl, useAuthentication, error, resolved }),
    [httpUrl, useAuthentication, error, resolved]
  );

  return { src, error, ref };
};
