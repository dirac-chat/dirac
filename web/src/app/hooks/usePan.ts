import { MouseEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** How far something enlarged is moved, in its own pixels before it is enlarged. */
export type Pan = { translateX: number; translateY: number };

const MIDDLE: Pan = { translateX: 0, translateY: 0 };

/**
 * Moves what is shown at `zoom` with the left button of the mouse, as far as
 * the pointer goes. At 1 it stands in the middle, unless it is `held` there in
 * another way, which moves it with `setPan`.
 */
export const usePan = (zoom: number, held = false) => {
  const [moved, setPan] = useState(MIDDLE);
  const [grabbed, setGrabbed] = useState(false);
  const whole = zoom === 1;
  const inMiddle = whole && !held;

  const zoomRef = useRef(zoom);
  useLayoutEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  useLayoutEffect(() => {
    if (inMiddle) setPan(MIDDLE);
  }, [inMiddle]);

  const letGoRef = useRef<() => void>(undefined);
  useEffect(() => () => letGoRef.current?.(), []);

  const onMouseDown = useCallback((down: MouseEvent<HTMLElement>) => {
    if (down.button !== 0 || zoomRef.current === 1) return;
    letGoRef.current?.();
    // Else the movement selects the text it goes over.
    down.preventDefault();

    const following = new AbortController();
    const letGo = () => {
      following.abort();
      letGoRef.current = undefined;
      setGrabbed(false);
    };
    letGoRef.current = letGo;
    setGrabbed(true);

    let { clientX, clientY } = down;
    const follow = (move: globalThis.MouseEvent) => {
      // The left button is the odd one. It was let go where nobody told of it.
      if (move.buttons % 2 === 0) {
        letGo();
        return;
      }
      // Nothing under the pointer is meant.
      move.stopPropagation();
      const scale = zoomRef.current;
      const [x, y] = [(move.clientX - clientX) / scale, (move.clientY - clientY) / scale];
      ({ clientX, clientY } = move);
      // The wheel may have made it whole meanwhile.
      if (scale === 1) return;
      setPan((pan) => ({ translateX: pan.translateX + x, translateY: pan.translateY + y }));
    };
    const release = (up: globalThis.MouseEvent) => {
      if (up.button === 0) letGo();
    };
    // Before anything else hears of it, and wherever the pointer is.
    const everywhere = { capture: true, signal: following.signal };
    window.addEventListener('mousemove', follow, everywhere);
    window.addEventListener('mouseup', release, everywhere);
  }, []);

  let cursor: 'initial' | 'grab' | 'grabbing' = 'initial';
  if (!whole) cursor = grabbed ? 'grabbing' : 'grab';

  return { pan: inMiddle ? MIDDLE : moved, setPan, cursor, onMouseDown };
};
