import { MouseEvent, useCallback, useLayoutEffect, useRef } from 'react';

/** Longer than between the two presses of a double click. */
const SETTLES_MS = 500;

/** Marks a button that acts on somebody, or what is around it, for `useMeantPress`. */
export const ACT = { 'data-act': '' };

/**
 * For the frame around buttons that act on somebody at once (`ACT`): a press
 * that comes just after they changed (`offered` names what there is) was meant
 * for what stood there before, and does nothing.
 */
export const useMeantPress = (offered: string) => {
  const last = useRef(offered);
  const changedAt = useRef(-Infinity);
  useLayoutEffect(() => {
    if (last.current === offered) return;
    last.current = offered;
    changedAt.current = performance.now();
  }, [offered]);
  return useCallback((evt: MouseEvent) => {
    if (performance.now() - changedAt.current > SETTLES_MS) return;
    if (!(evt.target instanceof Element) || !evt.target.closest('[data-act]')) return;
    evt.stopPropagation();
    // A button that sends its form does so by itself.
    evt.preventDefault();
  }, []);
};
