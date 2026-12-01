import { useEffect, useMemo, useRef } from 'react';

export type OnIntersectionCallback = (entries: IntersectionObserverEntry[]) => void;

export type IntersectionObserverOpts = {
  root?: Element | Document | null;
  rootMargin?: string;
  threshold?: number | number[];
};

/**
 * Stable handle returned by `useIntersectionObserver`. Its identity never
 * changes for the lifetime of the component, so it can be used as a hook
 * dependency without causing re-runs when the underlying observer is
 * re-created.
 */
export type IntersectionObserverHandle = {
  observe: (target: Element) => void;
  unobserve: (target: Element) => void;
};

export const getIntersectionObserverEntry = (
  target: Element | Document,
  entries: IntersectionObserverEntry[]
): IntersectionObserverEntry | undefined => entries.find((entry) => entry.target === target);

export const useIntersectionObserver = (
  onIntersectionCallback: OnIntersectionCallback,
  opts?: IntersectionObserverOpts | (() => IntersectionObserverOpts),
  observeElement?: Element | null | (() => Element | null)
): IntersectionObserverHandle => {
  const observerRef = useRef<IntersectionObserver>(undefined);
  // Targets registered through the handle. They outlive the observer so a
  // target registered before the observer exists (callback refs run during
  // commit, before effects) or before an option change is attached to the
  // observer that is live at that time.
  const targetsRef = useRef<Set<Element>>(undefined);
  if (!targetsRef.current) targetsRef.current = new Set();

  const handle = useMemo<IntersectionObserverHandle>(
    () => ({
      observe: (target) => {
        targetsRef.current?.add(target);
        observerRef.current?.observe(target);
      },
      unobserve: (target) => {
        targetsRef.current?.delete(target);
        observerRef.current?.unobserve(target);
      },
    }),
    []
  );

  // The observer is created in an effect (not during render) because `opts`
  // callbacks typically read refs that are only populated after commit, e.g.
  // the scroll container used as `root`. Holding it in a ref instead of state
  // avoids an extra render of the caller after mount.
  useEffect(() => {
    const initOpts = typeof opts === 'function' ? opts() : opts;
    const observer = new IntersectionObserver(onIntersectionCallback, initOpts);
    observerRef.current = observer;
    targetsRef.current?.forEach((target) => observer.observe(target));
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = undefined;
    };
  }, [onIntersectionCallback, opts]);

  useEffect(() => {
    const element = typeof observeElement === 'function' ? observeElement() : observeElement;
    if (!element) return undefined;
    handle.observe(element);
    return () => {
      handle.unobserve(element);
    };
  }, [handle, observeElement]);

  return handle;
};
