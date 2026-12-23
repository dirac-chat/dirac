import { useCallback } from 'react';
import { useResizeObserver } from './useResizeObserver';

/**
 * Calls `onResize` with the size of an element, in whole CSS pixels with its
 * padding and without its border and scroll bar: once soon after mounting, then
 * at each change. Both functions have to keep their identity across renders.
 */
export const useElementSizeObserver = <T extends Element>(
  element: () => T | null,
  onResize: (width: number, height: number, element: T) => void
): void => {
  useResizeObserver(
    useCallback(
      (entries) =>
        entries.forEach(({ target }) =>
          onResize(target.clientWidth, target.clientHeight, target as T)
        ),
      [onResize]
    ),
    element
  );
};
