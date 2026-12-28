import { useEffect } from 'react';

/**
 * Calls `onResize` with the size of an element, in whole CSS pixels with its
 * padding and without its border and scroll bar: once soon after mounting, then
 * at each change. Both functions have to keep their identity across renders.
 */
export const useElementSizeObserver = <T extends Element>(
  element: () => T | null,
  onResize: (width: number, height: number, element: T) => void
): void => {
  useEffect(() => {
    const watched = element();
    if (!watched) return undefined;
    const observer = new ResizeObserver(() =>
      onResize(watched.clientWidth, watched.clientHeight, watched)
    );
    observer.observe(watched);
    return () => observer.disconnect();
  }, [element, onResize]);
};
