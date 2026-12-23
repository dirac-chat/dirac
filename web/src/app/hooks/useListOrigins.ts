import { RefObject, useCallback, useEffect, useLayoutEffect, useState } from 'react';

/**
 * Where each list starts in the scrolling element, kept current as what is
 * above it changes height (collapsing, pinning, an invite). A virtualizer
 * that is told so (`scrollMargin`) mounts the rows that are in view, and not
 * those that would be were its list the only one.
 */
export const useListOrigins = (
  scrollRef: RefObject<HTMLElement | null>,
  listRefs: RefObject<HTMLElement | null>[]
): number[] => {
  const [origins, setOrigins] = useState<number[]>(() => listRefs.map(() => 0));
  const measure = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const top = scroll.getBoundingClientRect().top - scroll.scrollTop;
    const next = listRefs.map((ref) =>
      ref.current ? Math.round(ref.current.getBoundingClientRect().top - top) : 0
    );
    setOrigins((current) =>
      current.length === next.length && current.every((value, i) => value === next[i])
        ? current
        : next
    );
    // The refs are stable; the list of them is made anew on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRef]);
  useLayoutEffect(measure);
  useEffect(() => {
    const content = scrollRef.current?.firstElementChild;
    if (!content) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollRef, measure]);
  return origins;
};
