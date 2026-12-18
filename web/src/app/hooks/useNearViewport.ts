import { useEffect, useLayoutEffect, useState } from 'react';
import { awaitPictureTurn } from '../utils/media/pictureLoadOrder';
import {
  nearViewportArea,
  observeIntersection,
  withinMargin,
} from '../utils/media/packMediaVisibility';

// About three screens each way: a picture has loaded by the time even a quick
// scroll reaches it.
export const NEAR_VIEWPORT_MARGIN = '2400px 0px';

/**
 * Latches `true` once `element` enters within `margin` of its scroll root (or
 * immediately when `IntersectionObserver` is unavailable, such as in jsdom or
 * Node unit tests). Never flips back to `false` while mounted, so media that
 * has started loading or been shown is never unloaded off-screen.
 *
 * Measured once before the first paint, so that a tile mounted where it can
 * be seen (or again, scrolled back to) loads at once, as it did before it was
 * gated, instead of waiting a frame for the observer's first answer. An
 * ancestor that clips the tile, such as a strip of pictures that scrolls
 * sideways, is measured in its place (see `nearViewportArea`).
 */
export const useNearViewport = (
  element: Element | null,
  margin = NEAR_VIEWPORT_MARGIN
): boolean => {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');

  useLayoutEffect(() => {
    if (near || !element) return undefined;
    const { root, target } = nearViewportArea(element);
    if (withinMargin(target, root, margin)) {
      setNear(true);
      return undefined;
    }
    return observeIntersection(
      root,
      target,
      (isIntersecting) => {
        if (isIntersecting) setNear(true);
      },
      margin
    );
  }, [element, margin, near]);

  return near;
};

/**
 * Whether a picture in `element` may load: at once when it is on screen, and
 * when it is only near the screen, once its turn comes (no picture on screen
 * is loading; see `pictureLoadOrder`). `onScreen` says which, for its load to
 * be counted as one on screen. Both latch like `useNearViewport`.
 */
export const usePictureTurn = (element: Element | null): { load: boolean; onScreen: boolean } => {
  const near = useNearViewport(element);
  const onScreen = useNearViewport(element, '0px');
  const [turn, setTurn] = useState(false);

  useEffect(() => {
    if (!near || onScreen || turn) return undefined;
    return awaitPictureTurn(() => setTurn(true));
  }, [near, onScreen, turn]);

  return { load: onScreen || (near && turn), onScreen };
};
