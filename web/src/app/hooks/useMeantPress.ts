import { MouseEvent, useCallback, useLayoutEffect, useRef } from 'react';

/** Longer than between the two presses of a double click. */
const SETTLES_MS = 500;
/** Drawn by then, also where the browser tells no frame. */
const DRAWN_MS = 1000;

/** Marks a button that acts on somebody, or what is around it, for `useMeantPress`. */
export const ACT = { 'data-act': '' };

/** When a press was made. A page that stood still is told of it only later. */
const madeAt = ({ nativeEvent }: MouseEvent): number => {
  const now = performance.now();
  const { timeStamp } = nativeEvent;
  // Some web engines have counted from elsewhere.
  return timeStamp > now - 60_000 && timeStamp < now ? timeStamp : now;
};

/**
 * For the frame around buttons that act on somebody at once (`ACT`): a press
 * made before or just after they changed in sight (`offered` names what there
 * is) was meant for what stood there before, and does nothing. Neither does
 * the second press of a double click.
 */
export const useMeantPress = (offered: string) => {
  const last = useRef(offered);
  /** Since when the user can see what there is; not yet, until it is drawn. */
  const seenAt = useRef(-Infinity);
  const pressedAt = useRef(-Infinity);
  useLayoutEffect(() => {
    if (last.current === offered) return undefined;
    last.current = offered;
    seenAt.current = Infinity;
    let timer = 0;
    const seen = () => {
      window.clearTimeout(timer);
      if (seenAt.current === Infinity) seenAt.current = performance.now();
    };
    timer = window.setTimeout(seen, DRAWN_MS);
    // A frame is told of before it is drawn.
    const frame = window.requestAnimationFrame(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(seen);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [offered]);
  return useCallback((evt: MouseEvent) => {
    if (!(evt.target instanceof Element) || !evt.target.closest('[data-act]')) return;
    const at = madeAt(evt);
    if (at - Math.max(seenAt.current, pressedAt.current) > SETTLES_MS) {
      pressedAt.current = at;
      return;
    }
    evt.stopPropagation();
    // A button that sends its form does so by itself.
    evt.preventDefault();
  }, []);
};
