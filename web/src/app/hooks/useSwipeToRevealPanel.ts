import { useRef, useCallback, useEffect, useLayoutEffect } from 'react';

export interface SwipePanelConfig {
  isNavOpen: boolean;
  setNavOpen: (open: boolean) => void;
  getTravel: () => number;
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
  /**
   * Whether a left-swipe on the open nav may slide the content back in. False
   * on index routes, where mobile renders no content — closing the nav there
   * would reveal an empty page. Default: true
   */
  canCloseNav?: boolean;
}

const SNAP_TRANSITION = 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)';

/**
 * Discord-like swipe gesture for the mobile navigation panel.
 *
 *   - content showing → swipe right slides it away to reveal the nav
 *   - nav showing     → swipe left slides the content back over it
 *
 * The hook manages touch events directly on the DOM for 60fps tracking. All
 * transient drag state lives in refs — no re-renders during the gesture.
 *
 * Returns three ref callbacks:
 *   - `rootRef`    — the layout root that holds BOTH layers. Touch listeners go
 *                    here so the gesture works whichever layer is on screen (the
 *                    content layer is translated fully off-screen while the nav
 *                    is open, so listening on it alone can never close the nav).
 *   - `contentRef` — the content layer that is translated by the gesture.
 *   - `scrimRef`   — optional: the tap-to-close scrim over the content. While
 *                    dragging, its opacity tracks the drag so the dim follows
 *                    the finger; on settle the inline value is cleared and the
 *                    CSS `data-visible` transition takes over again.
 */
export function useSwipeToRevealPanel(config: SwipePanelConfig): {
  rootRef: React.RefCallback<HTMLElement>;
  contentRef: React.RefCallback<HTMLElement>;
  scrimRef: React.RefCallback<HTMLElement>;
} {
  const {
    isNavOpen,
    setNavOpen,
    getTravel: getNavWidth,
    threshold = 0.3,
    minSwipeDistance = 10,
    verticalDeadZoneRatio = 0.75,
    canCloseNav = true,
  } = config;

  // Stable refs for the current values (avoids stale closures in listeners)
  const isNavOpenRef = useRef(isNavOpen);
  isNavOpenRef.current = isNavOpen;
  const canCloseNavRef = useRef(canCloseNav);
  canCloseNavRef.current = canCloseNav;

  const rootElementRef = useRef<HTMLElement | null>(null);
  const contentElementRef = useRef<HTMLElement | null>(null);
  const scrimElementRef = useRef<HTMLElement | null>(null);
  const startTargetRef = useRef<Element | null>(null);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const currentXRef = useRef(0);
  const isDraggingRef = useRef(false);
  const directionLockedRef = useRef<'horizontal' | 'vertical' | null>(null);
  const startTimeRef = useRef(0);
  const touchActiveRef = useRef(false); // Whether touchstart was accepted (not bailed)
  // Whether the content layer has been on screen yet. Until it has, it is put
  // in place without sliding: a layer mounted afresh (another account's
  // client, a settings page) must open where the panel already is, not slide
  // there from the closed position.
  const shownRef = useRef(false);

  // Hand the scrim back to its CSS transition (driven by data-visible).
  const releaseScrim = useCallback(() => {
    if (!scrimElementRef.current) return;
    scrimElementRef.current.style.opacity = '';
    scrimElementRef.current.style.transition = '';
  }, []);

  // Settle the panel back to its committed open/closed position (no state change).
  const settleToCommitted = useCallback(() => {
    releaseScrim();
    if (!contentElementRef.current) return;
    const navWidth = getNavWidth();
    contentElementRef.current.style.transition = shownRef.current ? SNAP_TRANSITION : 'none';
    contentElementRef.current.style.transform = isNavOpenRef.current
      ? `translateX(${navWidth}px)`
      : 'translateX(0)';
  }, [getNavWidth, releaseScrim]);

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
      if (
        target.closest(
          '[data-no-swipe], input, textarea, [contenteditable="true"], [role="slider"]'
        )
      ) {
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

  // A swipe that lands on a horizontal scroller (image carousel, URL preview
  // strip, wide code block) which can still scroll in the swipe's direction
  // must scroll that element, not drag the nav — otherwise both happen at once.
  // At the scroller's edge it can't consume the gesture, so the nav swipe stays
  // available there (edge-swipe-like continuation).
  const horizontalScrollerCanConsume = useCallback((movingRight: boolean): boolean => {
    let el: Element | null = startTargetRef.current;
    const stop = rootElementRef.current;
    while (el && el !== stop) {
      if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1) {
        const canScroll = movingRight
          ? el.scrollLeft > 1
          : el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
        if (canScroll) {
          const { overflowX } = getComputedStyle(el);
          if (overflowX === 'auto' || overflowX === 'scroll') return true;
        }
      }
      el = el.parentElement;
    }
    return false;
  }, []);

  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      // Skip if touchstart was rejected (e.g. data-no-swipe) or the gesture was
      // handed off (vertical scroll, wrong direction, scroller consumed it).
      if (!touchActiveRef.current) return;
      // A second finger landed mid-gesture: abort rather than track touches[0].
      if (e.touches.length !== 1) {
        cancelGesture();
        return;
      }

      const touch = e.touches[0];
      const deltaX = touch.clientX - startXRef.current;
      const deltaY = touch.clientY - startYRef.current;

      // Lock direction once the finger has moved far enough
      if (directionLockedRef.current === null) {
        const absX = Math.abs(deltaX);
        const absY = Math.abs(deltaY);
        if (absX < minSwipeDistance && absY < minSwipeDistance) return;

        if (absY > absX * verticalDeadZoneRatio) {
          // Vertical scroll: hand the gesture back to the page for good.
          directionLockedRef.current = 'vertical';
          touchActiveRef.current = false;
          return;
        }
        directionLockedRef.current = 'horizontal';

        // Only the direction that moves the content toward the other state
        // starts a drag: closed → right (reveal nav), open → left (bring the
        // content back). Anything else — including a left-swipe on the open nav
        // when there is no content to come back to — is left to the page.
        const navOpen = isNavOpenRef.current;
        const movingRight = deltaX > 0;
        const validDirection = navOpen ? !movingRight && canCloseNavRef.current : movingRight;
        if (!validDirection || horizontalScrollerCanConsume(movingRight)) {
          touchActiveRef.current = false;
          return;
        }
      }

      if (directionLockedRef.current !== 'horizontal') return;

      const navWidth = getNavWidth();
      // Content rests at 0 (closed) or navWidth (open); the finger drags it from
      // there and it stays clamped to the track, so backing up past the start
      // simply parks it at the committed edge.
      const base = isNavOpenRef.current ? navWidth : 0;
      const translateX = Math.min(navWidth, Math.max(0, base + deltaX));

      // First horizontal move: remove transitions for immediate feedback
      if (!isDraggingRef.current) {
        if (contentElementRef.current) contentElementRef.current.style.transition = 'none';
        if (scrimElementRef.current) scrimElementRef.current.style.transition = 'none';
      }

      isDraggingRef.current = true;
      e.preventDefault();

      if (contentElementRef.current) {
        contentElementRef.current.style.transform = `translateX(${translateX}px)`;
      }
      if (scrimElementRef.current && navWidth > 0) {
        scrimElementRef.current.style.opacity = String(translateX / navWidth);
      }

      currentXRef.current = touch.clientX;
    },
    [
      minSwipeDistance,
      verticalDeadZoneRatio,
      getNavWidth,
      cancelGesture,
      horizontalScrollerCanConsume,
    ]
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
    // The gesture toggles the nav when it traveled far (or fast) enough AWAY
    // from the committed position; a swipe that ended back where it started
    // — or beyond it — settles.
    const towardToggle = navOpen ? deltaX < 0 : deltaX > 0;
    const progress = Math.abs(deltaX) / navWidth;
    const toggle = towardToggle && (progress > threshold || velocity > velocityThreshold);
    const shouldOpen = navOpen ? !toggle : toggle;

    // Snap with transition
    if (contentElementRef.current) {
      contentElementRef.current.style.transition = SNAP_TRANSITION;
      contentElementRef.current.style.transform = shouldOpen
        ? `translateX(${navWidth}px)`
        : 'translateX(0)';
    }
    releaseScrim();

    setNavOpen(shouldOpen);
    touchActiveRef.current = false;
    isDraggingRef.current = false;
    directionLockedRef.current = null;
  }, [getNavWidth, threshold, setNavOpen, settleToCommitted, releaseScrim]);

  // touchcancel means something else took the touch sequence over — most
  // importantly the Android system back gesture claiming an edge swipe, but
  // also a native scroll or a system dialog. Never commit a toggle from it:
  // a quick edge flick already crosses the velocity threshold, and committing
  // would stack our nav toggle on top of the back navigation the system is
  // performing. Settle to the committed position instead.
  const handleTouchCancel = useCallback(() => {
    cancelGesture();
  }, [cancelGesture]);

  // Attach/detach touch listeners via ref callback
  const listenersRef = useRef({
    touchstart: handleTouchStart,
    touchmove: handleTouchMove,
    touchend: handleTouchEnd,
    touchcancel: handleTouchCancel,
  });

  // Keep listeners ref up to date
  listenersRef.current = {
    touchstart: handleTouchStart,
    touchmove: handleTouchMove,
    touchend: handleTouchEnd,
    touchcancel: handleTouchCancel,
  };

  // Stable event handlers that delegate to the latest ref.
  // touchend/touchcancel don't use the event — the handler reads from refs.
  const stableHandlers = useRef({
    touchstart: (e: TouchEvent) => listenersRef.current.touchstart(e),
    touchmove: (e: TouchEvent) => listenersRef.current.touchmove(e),
    touchend: () => listenersRef.current.touchend(),
    touchcancel: () => listenersRef.current.touchcancel(),
  });

  const rootRef = useCallback((node: HTMLElement | null) => {
    const prev = rootElementRef.current;
    if (prev) {
      prev.removeEventListener('touchstart', stableHandlers.current.touchstart);
      prev.removeEventListener('touchmove', stableHandlers.current.touchmove);
      prev.removeEventListener('touchend', stableHandlers.current.touchend);
      prev.removeEventListener('touchcancel', stableHandlers.current.touchcancel);
    }

    rootElementRef.current = node;

    if (node) {
      node.addEventListener('touchstart', stableHandlers.current.touchstart, { passive: true });
      node.addEventListener('touchmove', stableHandlers.current.touchmove, { passive: false });
      node.addEventListener('touchend', stableHandlers.current.touchend, { passive: true });
      node.addEventListener('touchcancel', stableHandlers.current.touchcancel, { passive: true });
    }
  }, []);

  // An element can stay in the document when its layout has no panel any more
  // (a window made wider): it gets back what the gesture had set on it, and
  // is put in its place at once when the panel returns.
  const settleRef = useRef(settleToCommitted);
  settleRef.current = settleToCommitted;
  const contentRef = useCallback((node: HTMLElement | null) => {
    const prev = contentElementRef.current;
    if (prev) {
      prev.style.transform = '';
      prev.style.transition = '';
    }
    contentElementRef.current = node;
    shownRef.current = false;
    if (!node) return;
    settleRef.current();
    // Two frames: the first runs before the layer's first paint.
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        if (contentElementRef.current === node) shownRef.current = true;
      })
    );
  }, []);

  const scrimRef = useCallback((node: HTMLElement | null) => {
    scrimElementRef.current = node;
  }, []);

  // External navigation (including hardware Back) cancels any in-flight drag.
  // Before the paint: a layer mounted with the panel open is drawn open.
  useLayoutEffect(() => {
    cancelGesture();
  }, [isNavOpen, canCloseNav, cancelGesture]);

  useEffect(() => {
    window.addEventListener('resize', cancelGesture);
    return () => window.removeEventListener('resize', cancelGesture);
  }, [cancelGesture]);

  return { rootRef, contentRef, scrimRef };
}
