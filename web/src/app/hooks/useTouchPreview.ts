import { TouchEventHandler, useCallback, useEffect, useRef } from 'react';

/** A touch hold that leaves scrolling and short taps alone. */
export function useTouchPreview(onPreview: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const origin = useRef<{ x: number; y: number }>();
  const suppressClick = useRef(false);
  const clear = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    origin.current = undefined;
  }, []);

  useEffect(() => clear, [clear]);

  const onTouchStart: TouchEventHandler<HTMLElement> = useCallback(
    (event) => {
      event.stopPropagation();
      clear();
      suppressClick.current = false;
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      origin.current = { x: touch.clientX, y: touch.clientY };
      timer.current = setTimeout(() => {
        timer.current = undefined;
        suppressClick.current = true;
        onPreview();
      }, 500);
    },
    [clear, onPreview]
  );
  const onTouchMove: TouchEventHandler<HTMLElement> = useCallback(
    (event) => {
      event.stopPropagation();
      const start = origin.current;
      const touch = event.touches[0];
      if (
        start &&
        (!touch ||
          event.touches.length !== 1 ||
          Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10)
      ) {
        suppressClick.current = true;
        clear();
      }
    },
    [clear]
  );
  const onTouchEnd: TouchEventHandler<HTMLElement> = useCallback(
    (event) => {
      event.stopPropagation();
      clear();
    },
    [clear]
  );
  const onTouchCancel: TouchEventHandler<HTMLElement> = useCallback(
    (event) => {
      event.stopPropagation();
      suppressClick.current = true;
      clear();
    },
    [clear]
  );

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, suppressClick, clear };
}
