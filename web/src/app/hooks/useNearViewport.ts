import { useEffect, useState } from 'react';
import { observeIntersection, packScrollRoot } from '../utils/media/packMediaVisibility';

export const NEAR_VIEWPORT_MARGIN = '800px 0px';

/**
 * Latches `true` once `element` enters within `margin` of its scroll root (or
 * immediately when `IntersectionObserver` is unavailable, such as in jsdom or
 * Node unit tests). Never flips back to `false` while mounted, so media that
 * has started loading or been shown is never unloaded off-screen.
 */
export const useNearViewport = (
  element: Element | null,
  margin = NEAR_VIEWPORT_MARGIN
): boolean => {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (near || !element) return undefined;
    const root = packScrollRoot(element);
    return observeIntersection(
      root,
      element,
      (isIntersecting) => {
        if (isIntersecting) setNear(true);
      },
      margin
    );
  }, [element, margin, near]);

  return near;
};
