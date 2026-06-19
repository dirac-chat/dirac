import { RefObject, useEffect } from 'react';
import { mobileOrTablet } from '../utils/user-agent';

const MOVE_THRESHOLD = 10;
// How long after the last momentum scroll event a touch is still treated as a
// "stop the fling" gesture rather than an activation.
const MOMENTUM_LINGER_MS = 150;

/**
 * Swallow click events inside a scroll container when they are the tail end of
 * a scroll gesture rather than a deliberate tap.
 *
 * On touch screens a small-movement drag, or a tap that lands while the list is
 * still gliding from a fling, otherwise fires a `click` on whatever was under
 * the finger — opening images, profiles or menus the user never meant to open.
 * A capture-phase listener on the scroll element catches that click before it
 * reaches any descendant handler and cancels it. Genuine taps (no movement, no
 * momentum in flight) are left alone, so every existing opener keeps working.
 *
 * Touch-only: on a mouse the listeners are never attached, so desktop clicks
 * and wheel scrolling are unaffected.
 */
export const useSuppressClickAfterScroll = (ref: RefObject<HTMLElement | null>): void => {
  useEffect(() => {
    const el = ref.current;
    if (!el || !mobileOrTablet()) return undefined;

    let startX = 0;
    let startY = 0;
    let tracking = false;
    let moved = false;
    let interruptedMomentum = false;
    let momentumActive = false;
    let momentumTimer: number | undefined;

    const clearMomentumTimer = () => {
      if (momentumTimer !== undefined) {
        window.clearTimeout(momentumTimer);
        momentumTimer = undefined;
      }
    };

    const onTouchStart = (evt: TouchEvent) => {
      // A finger landing while a fling is still decelerating is a "stop the
      // scroll" gesture — its click must not activate anything.
      interruptedMomentum = momentumActive;

      if (evt.touches.length !== 1) {
        moved = true;
        tracking = false;
        return;
      }
      const touch = evt.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      moved = false;
      tracking = true;
    };

    const onTouchMove = (evt: TouchEvent) => {
      if (!tracking) return;
      const touch = evt.touches[0];
      if (!touch) return;
      if (
        Math.abs(touch.clientX - startX) > MOVE_THRESHOLD ||
        Math.abs(touch.clientY - startY) > MOVE_THRESHOLD
      ) {
        moved = true;
      }
    };

    const onTouchEnd = () => {
      tracking = false;
    };

    const onScroll = () => {
      // Scroll events with no finger down are momentum from a fling.
      if (tracking) return;
      momentumActive = true;
      clearMomentumTimer();
      momentumTimer = window.setTimeout(() => {
        momentumActive = false;
      }, MOMENTUM_LINGER_MS);
    };

    const onClickCapture = (evt: MouseEvent) => {
      if (moved || interruptedMomentum) {
        evt.stopPropagation();
        evt.preventDefault();
      }
      moved = false;
      interruptedMomentum = false;
    };

    const passive = { capture: true, passive: true } as const;
    el.addEventListener('touchstart', onTouchStart, passive);
    el.addEventListener('touchmove', onTouchMove, passive);
    el.addEventListener('touchend', onTouchEnd, passive);
    el.addEventListener('touchcancel', onTouchEnd, passive);
    el.addEventListener('scroll', onScroll, passive);
    el.addEventListener('click', onClickCapture, { capture: true });

    return () => {
      clearMomentumTimer();
      el.removeEventListener('touchstart', onTouchStart, { capture: true });
      el.removeEventListener('touchmove', onTouchMove, { capture: true });
      el.removeEventListener('touchend', onTouchEnd, { capture: true });
      el.removeEventListener('touchcancel', onTouchEnd, { capture: true });
      el.removeEventListener('scroll', onScroll, { capture: true });
      el.removeEventListener('click', onClickCapture, { capture: true });
    };
  }, [ref]);
};
