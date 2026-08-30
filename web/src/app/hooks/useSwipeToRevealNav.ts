import { useRef, useCallback, useEffect } from 'react';
import { useSetMobileNavOpen, useMobileNavOpenValue } from '../state/mobileNav';

interface SwipeConfig {
  /**
   * Fraction of viewport width that must be crossed to snap open/closed.
   * Default: 0.3
   */
  threshold?: number;
  /**
   * Minimum horizontal distance (px) before swipe direction is locked.
   * Default: 10
   */
  minSwipeDistance?: number;
  /**
   * Max ratio of vertical-to-horizontal movement to still count as horizontal.
   * Default: 0.75
   */
  verticalDeadZoneRatio?: number;
}

/**
 * Discord-like swipe gesture for revealing the navigation panel on mobile.
 *
 * The hook manages touch events directly on the DOM element for 60fps tracking.
 * All transient drag state lives in refs — no re-renders during the gesture.
 *
 * Returns a `containerRef` callback to attach to the content layer element
 * (the element that slides right to reveal the nav behind it).
 */
export function useSwipeToRevealNav(config: SwipeConfig = {}): {
  containerRef: React.RefCallback<HTMLElement>;
} {
  const {
    threshold = 0.3,
    minSwipeDistance = 10,
    verticalDeadZoneRatio = 0.75,
  } = config;

  const setNavOpen = useSetMobileNavOpen();
  const isNavOpen = useMobileNavOpenValue();

  // Stable ref for the current isNavOpen value (avoids stale closures in listeners)
  const isNavOpenRef = useRef(isNavOpen);
  isNavOpenRef.current = isNavOpen;

  const elementRef = useRef<HTMLElement | null>(null);
  const startTargetRef = useRef<Element | null>(null);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const currentXRef = useRef(0);
  const isDraggingRef = useRef(false);
  const directionLockedRef = useRef<'horizontal' | 'vertical' | null>(null);
  const startTimeRef = useRef(0);
  const touchActiveRef = useRef(false); // Whether touchstart was accepted (not bailed)

  const getNavWidth = useCallback(() => window.innerWidth, []);

  // Settle the panel back to its committed open/closed position (no state change).
  const settleToCommitted = useCallback(() => {
    if (!elementRef.current) return;
    const navWidth = getNavWidth();
    elementRef.current.style.transition = 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)';
    elementRef.current.style.transform = isNavOpenRef.current
      ? `translateX(${navWidth}px)`
      : 'translateX(0)';
  }, [getNavWidth]);

  // Abort an in-flight gesture: snap back to the committed position and clear
  // all transient drag state so stray touchmove/touchend events are ignored.
  const cancelGesture = useCallback(() => {
    settleToCommitted();
    touchActiveRef.current = false;
    isDraggingRef.current = false;
    directionLockedRef.current = null;
  }, [settleToCommitted]);

  const handleTouchStart = useCallback(
    (e: TouchEvent) => {
      // A nav swipe is a single-finger gesture. If a second finger is down
      // (two-finger tap, pinch, etc.) this is not a swipe — bail and cancel any
      // in-flight drag. Otherwise touches[0] jumps between finger positions when
      // one lifts and fakes a large horizontal delta, sliding the timeline shut.
      if (e.touches.length !== 1) {
        cancelGesture();
        return;
      }

      // Don't start swipe on elements that have their own horizontal interaction
      const target = e.target as HTMLElement;
      if (target.closest('[data-no-swipe]')) {
        touchActiveRef.current = false;
        return;
      }

      touchActiveRef.current = true;
      startTargetRef.current = target;
      const touch = e.touches[0];
      startXRef.current = touch.clientX;
      startYRef.current = touch.clientY;
      currentXRef.current = touch.clientX;
      isDraggingRef.current = false;
      directionLockedRef.current = null;
      startTimeRef.current = Date.now();
    },
    [cancelGesture]
  );

  // A right-swipe that lands on a horizontal scroller (image carousel, URL
  // preview strip, wide code block) which is scrolled away from its left edge
  // must scroll that element back, not drag the nav open — otherwise both
  // happen at once. At the left edge the scroller can't consume the gesture,
  // so the nav swipe stays available there (edge-swipe-like continuation).
  const horizontalScrollerCanScrollBack = useCallback((): boolean => {
    let el: Element | null = startTargetRef.current;
    const stop = elementRef.current;
    while (el && el !== stop) {
      if (
        el instanceof HTMLElement &&
        el.scrollWidth > el.clientWidth + 1 &&
        el.scrollLeft > 1
      ) {
        const { overflowX } = getComputedStyle(el);
        if (overflowX === 'auto' || overflowX === 'scroll') return true;
      }
      el = el.parentElement;
    }
    return false;
  }, []);

  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      // Skip if touchstart was rejected (e.g. data-no-swipe) or vertical scroll
      if (!touchActiveRef.current) return;
      // A second finger landed mid-gesture: abort so touches[0] can't jump to
      // the other finger and register a phantom swipe.
      if (e.touches.length !== 1) {
        cancelGesture();
        return;
      }
      if (directionLockedRef.current === 'vertical') return;

      const touch = e.touches[0];
      const deltaX = touch.clientX - startXRef.current;
      const deltaY = touch.clientY - startYRef.current;
      const absDeltaX = Math.abs(deltaX);
      const absDeltaY = Math.abs(deltaY);

      // Lock direction after minimum movement
      if (directionLockedRef.current === null) {
        if (absDeltaX < minSwipeDistance && absDeltaY < minSwipeDistance) return;

        if (absDeltaY > absDeltaX * verticalDeadZoneRatio) {
          directionLockedRef.current = 'vertical';
          return;
        }
        // Opening swipe over a scrolled horizontal scroller: let the scroller
        // have the gesture. Locking "vertical" ignores the rest of this drag.
        if (!isNavOpenRef.current && deltaX > 0 && horizontalScrollerCanScrollBack()) {
          directionLockedRef.current = 'vertical';
          return;
        }
        directionLockedRef.current = 'horizontal';
      }

      if (directionLockedRef.current !== 'horizontal') return;

      const navOpen = isNavOpenRef.current;
      const navWidth = getNavWidth();

      // Only allow swipe in the valid direction
      // Closed → only swipe right (deltaX > 0)
      // Open → only swipe left (deltaX < 0)
      if (!navOpen && deltaX <= 0) return;
      if (navOpen && deltaX >= 0) return;

      // First horizontal move: remove transition for immediate feedback
      if (!isDraggingRef.current && elementRef.current) {
        elementRef.current.style.transition = 'none';
      }

      isDraggingRef.current = true;
      e.preventDefault();

      let translateX: number;
      if (navOpen) {
        // Closing: start from navWidth, move left
        translateX = Math.max(0, navWidth + deltaX);
      } else {
        // Opening: start from 0, move right
        translateX = Math.min(navWidth, Math.max(0, deltaX));
      }

      if (elementRef.current) {
        elementRef.current.style.transform = `translateX(${translateX}px)`;
      }

      currentXRef.current = touch.clientX;
    },
    [minSwipeDistance, verticalDeadZoneRatio, getNavWidth, cancelGesture, horizontalScrollerCanScrollBack]
  );

  const handleTouchEnd = useCallback(() => {
    if (!touchActiveRef.current || !isDraggingRef.current) {
      // No drag committed — settle back to the committed position (clearing the
      // transform would assume "closed" and could snap an open panel shut) and
      // release the gesture so the next touch starts clean.
      settleToCommitted();
      touchActiveRef.current = false;
      return;
    }

    const navOpen = isNavOpenRef.current;
    const navWidth = getNavWidth();
    const deltaX = currentXRef.current - startXRef.current;
    const elapsed = Date.now() - startTimeRef.current;
    const velocity = Math.abs(deltaX) / Math.max(elapsed, 1); // px/ms

    const velocityThreshold = 0.5; // px/ms — fast flick snaps regardless of distance
    let shouldOpen: boolean;

    if (navOpen) {
      const progress = Math.abs(deltaX) / navWidth;
      shouldOpen = !(progress > threshold || velocity > velocityThreshold);
    } else {
      const progress = deltaX / navWidth;
      shouldOpen = progress > threshold || velocity > velocityThreshold;
    }

    // Snap with transition
    if (elementRef.current) {
      elementRef.current.style.transition = 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)';
      elementRef.current.style.transform = shouldOpen
        ? `translateX(${navWidth}px)`
        : 'translateX(0)';
    }

    setNavOpen(shouldOpen);
    touchActiveRef.current = false;
    isDraggingRef.current = false;
    directionLockedRef.current = null;
  }, [getNavWidth, threshold, setNavOpen, settleToCommitted]);

  // Attach/detach touch listeners via ref callback
  const listenersRef = useRef({
    touchstart: handleTouchStart,
    touchmove: handleTouchMove,
    touchend: handleTouchEnd,
    touchcancel: handleTouchEnd,
  });

  // Keep listeners ref up to date
  listenersRef.current = {
    touchstart: handleTouchStart,
    touchmove: handleTouchMove,
    touchend: handleTouchEnd,
    touchcancel: handleTouchEnd,
  };

  // Stable event handlers that delegate to the latest ref.
  // touchend/touchcancel don't use the event — the handler reads from refs.
  const stableHandlers = useRef({
    touchstart: (e: TouchEvent) => listenersRef.current.touchstart(e),
    touchmove: (e: TouchEvent) => listenersRef.current.touchmove(e),
    touchend: (_e: TouchEvent) => listenersRef.current.touchend(),
    touchcancel: (_e: TouchEvent) => listenersRef.current.touchcancel(),
  });

  const containerRef = useCallback((node: HTMLElement | null) => {
    const prev = elementRef.current;
    if (prev) {
      prev.removeEventListener('touchstart', stableHandlers.current.touchstart);
      prev.removeEventListener('touchmove', stableHandlers.current.touchmove);
      prev.removeEventListener('touchend', stableHandlers.current.touchend);
      prev.removeEventListener('touchcancel', stableHandlers.current.touchcancel);
    }

    elementRef.current = node;

    if (node) {
      node.addEventListener('touchstart', stableHandlers.current.touchstart, { passive: true });
      node.addEventListener('touchmove', stableHandlers.current.touchmove, { passive: false });
      node.addEventListener('touchend', stableHandlers.current.touchend, { passive: true });
      node.addEventListener('touchcancel', stableHandlers.current.touchcancel, { passive: true });
    }
  }, []);

  // Sync transform when isNavOpen changes externally (e.g. back button, channel tap)
  useEffect(() => {
    if (!elementRef.current || isDraggingRef.current) return;
    const navWidth = getNavWidth();
    elementRef.current.style.transition = 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)';
    elementRef.current.style.transform = isNavOpen
      ? `translateX(${navWidth}px)`
      : 'translateX(0)';
  }, [isNavOpen, getNavWidth]);

  return { containerRef };
}
