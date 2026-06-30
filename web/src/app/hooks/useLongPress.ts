import { useCallback, useRef } from 'react';

const LONG_PRESS_DURATION = 500;
const LONG_PRESS_MOVE_THRESHOLD = 10;

const INTERACTIVE_SELECTORS =
  'a, button, [role="button"], input, textarea, select, [contenteditable]';

type LongPressPoint = {
  x: number;
  y: number;
};

type LongPressHandler = (point: LongPressPoint) => void;

type LongPressHandlers = {
  onTouchStart: React.TouchEventHandler;
  onTouchMove: React.TouchEventHandler;
  onTouchEnd: React.TouchEventHandler;
  onTouchCancel: React.TouchEventHandler;
};

type LongPressOptions = {
  /**
   * By default long-press does not fire when the press starts on an interactive
   * element (button, link, input, …) so those keep their own touch behavior.
   * Set to `false` to long-press an interactive element itself (e.g. a button
   * whose long-press opens a menu).
   */
  ignoreInteractive?: boolean;
};

export const useLongPress = (
  onLongPress: LongPressHandler,
  options: LongPressOptions = {}
): LongPressHandlers => {
  const { ignoreInteractive = true } = options;
  const timerRef = useRef<number>();
  const startRef = useRef<LongPressPoint | null>(null);
  const firedRef = useRef(false);

  const clear = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    startRef.current = null;
  }, []);

  const onTouchStart: React.TouchEventHandler = useCallback(
    (evt) => {
      const touch = evt.touches[0];
      if (!touch || evt.touches.length !== 1) return;

      // Don't intercept long-press on interactive elements (buttons, links, etc.)
      // so they can handle their own touch behaviors
      const target = evt.target as Element;
      if (ignoreInteractive && target.closest(INTERACTIVE_SELECTORS)) return;

      const point: LongPressPoint = { x: touch.clientX, y: touch.clientY };
      startRef.current = point;
      firedRef.current = false;

      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        firedRef.current = true;

        // Clear any text selection the browser may have started
        window.getSelection()?.removeAllRanges();

        onLongPress(point);
      }, LONG_PRESS_DURATION);
    },
    [onLongPress, ignoreInteractive]
  );

  const onTouchMove: React.TouchEventHandler = useCallback(
    (evt) => {
      if (!startRef.current) return;

      if (firedRef.current) {
        // Long press already fired — prevent the browser from scrolling
        // while the user's finger is still down.
        evt.preventDefault();
        return;
      }

      const touch = evt.touches[0];
      if (!touch) return;

      const deltaX = touch.clientX - startRef.current.x;
      const deltaY = touch.clientY - startRef.current.y;
      if (
        Math.abs(deltaX) > LONG_PRESS_MOVE_THRESHOLD ||
        Math.abs(deltaY) > LONG_PRESS_MOVE_THRESHOLD
      ) {
        clear();
      }
    },
    [clear]
  );

  const onTouchEnd: React.TouchEventHandler = useCallback(
    (evt) => {
      if (firedRef.current) {
        // Prevent the tap/click that follows a successful long press
        evt.preventDefault();
      }
      clear();
    },
    [clear]
  );

  const onTouchCancel: React.TouchEventHandler = useCallback(() => {
    clear();
  }, [clear]);

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel };
};
