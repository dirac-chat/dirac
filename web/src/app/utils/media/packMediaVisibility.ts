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
  // Every subscriber of a target, so that two on one element (and margin)
  // each hear of it, and one leaving does not stop the other.
  subscribers: Map<Element, Set<IntersectionSubscriber>>;
  // What the observer last said of each target: a subscriber that joins a
  // target already observed gets no first callback of its own from it.
  last: Map<Element, boolean>;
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

  const subscribers = new Map<Element, Set<IntersectionSubscriber>>();
  const last = new Map<Element, boolean>();
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        const callbacks = subscribers.get(entry.target);
        if (!callbacks) return;
        last.set(entry.target, entry.isIntersecting);
        [...callbacks].forEach((callback) => callback(entry.isIntersecting));
      });
    },
    { root, rootMargin: margin }
  );
  const entry: ObserverEntry = { observer, subscribers, last };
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
  // A subscription of its own, so the same function subscribed twice is
  // also two subscriptions.
  const subscription: IntersectionSubscriber = (isIntersecting) => callback(isIntersecting);
  const callbacks = entry.subscribers.get(target);
  if (callbacks) {
    callbacks.add(subscription);
    // Observed already: the observer says nothing new until the target
    // moves, so the new subscriber hears what it last said.
    if (entry.last.has(target)) {
      const known = entry.last.get(target) === true;
      queueMicrotask(() => {
        if (entry.subscribers.get(target)?.has(subscription)) subscription(known);
      });
    }
  } else {
    entry.subscribers.set(target, new Set([subscription]));
    entry.observer.observe(target);
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = entry.subscribers.get(target);
    current?.delete(subscription);
    if (current && current.size > 0) return;
    entry.observer.unobserve(target);
    entry.subscribers.delete(target);
    entry.last.delete(target);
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

/**
 * Where to ask whether `element` is near: the scroll root it is measured
 * against (`packScrollRoot`), and the element to observe for it. An observer's
 * margin widens its root alone; an ancestor below the root that clips the
 * element (a strip of pictures that scrolls sideways) cuts it off at its own
 * edge, so a tile past that edge would never come near however close the
 * strip is. The outermost such ancestor stands for the element instead: the
 * strip comes near, and with it every tile in it.
 */
export const nearViewportArea = (element: Element): { root: Element | null; target: Element } => {
  const root = packScrollRoot(element);
  let target = element;
  let parent = element.parentElement;
  while (
    parent &&
    parent !== root &&
    parent !== document.body &&
    parent !== document.documentElement
  ) {
    const style = getComputedStyle(parent);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') target = parent;
    parent = parent.parentElement;
  }
  return { root, target };
};

const pixelMargins = (margin: string): [number, number, number, number] => {
  const [top = 0, right = top, bottom = top, left = right] = margin
    .trim()
    .split(/\s+/)
    .map((part) => Number.parseFloat(part) || 0);
  return [top, right, bottom, left];
};

/**
 * Whether `target` lies within `margin` (in pixels, as an observer's
 * `rootMargin`) of `root`, or of the viewport when `root` is null, measured
 * now. One without a box (`display: none`) is not.
 */
export const withinMargin = (target: Element, root: Element | null, margin: string): boolean => {
  if (target.getClientRects().length === 0) return false;
  const box = target.getBoundingClientRect();
  const area = root
    ? root.getBoundingClientRect()
    : { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth };
  const [top, right, bottom, left] = pixelMargins(margin);
  return (
    box.bottom >= area.top - top &&
    box.top <= area.bottom + bottom &&
    box.right >= area.left - left &&
    box.left <= area.right + right
  );
};
