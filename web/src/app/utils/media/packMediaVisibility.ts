export type ResolvedObjectUrl = {
  key: string;
  src: string;
};

// Failed or stale requests never bypass the authenticated, policy-aware resolver.
export const selectCachedMediaSrc = ({
  httpUrl,
  error,
  resolved,
}: {
  httpUrl: string | undefined;
  error: boolean;
  resolved?: ResolvedObjectUrl;
}): string | undefined => {
  if (!httpUrl) return undefined;
  if (error) return undefined;
  if (resolved?.key === httpUrl) return resolved.src;
  return undefined;
};

export type IntersectionSubscriber = (isIntersecting: boolean) => void;

type ObserverEntry = {
  observer: IntersectionObserver;
  subscribers: Map<Element, IntersectionSubscriber>;
};

// Observe actual visibility to release offscreen animations.
const ROOT_MARGIN = '0px';

// One IntersectionObserver per root, shared by every subscriber that asks
// for that root, rather than one observer per `<img>`. The emoji/sticker
// board alone can mount hundreds of items at once (see
// UseCachedMediaSrcResult['ref'] above), so 300 separate observers would be
// wasteful; a single shared observer per root costs the same to run as one
// but serves every subscriber.
const rootRegistry = new Map<Element | null, Map<string, ObserverEntry>>();

const getObserverEntry = (root: Element | null, margin: string): ObserverEntry => {
  const margins = rootRegistry.get(root) ?? new Map<string, ObserverEntry>();
  rootRegistry.set(root, margins);
  const existing = margins.get(margin);
  if (existing) return existing;

  const subscribers = new Map<Element, IntersectionSubscriber>();
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        subscribers.get(entry.target)?.(entry.isIntersecting);
      });
    },
    { root, rootMargin: margin }
  );
  const entry: ObserverEntry = { observer, subscribers };
  margins.set(margin, entry);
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
  callback: IntersectionSubscriber,
  margin = ROOT_MARGIN
): (() => void) => {
  // No IntersectionObserver (very old WebView, tests): load eagerly rather
  // than never.
  if (typeof IntersectionObserver === 'undefined') {
    callback(true);
    return () => undefined;
  }
  const entry = getObserverEntry(root, margin);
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
      const margins = rootRegistry.get(root);
      if (margins?.get(margin) === entry) margins.delete(margin);
      if (margins?.size === 0) rootRegistry.delete(root);
    }
  };
};

// Use the actual clipping/scroll ancestor, including the drawer's folds Scroll.
export const packScrollRoot = (element: Element): Element | null => {
  let parent = element.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(parent).overflowY)) return parent;
    parent = parent.parentElement;
  }
  return null;
};
