import type { Dispatch, MouseEventHandler, SetStateAction } from 'react';
import { useEffect, useRef, useState } from 'react';

/** How far a picture is moved, in its own pixels before it is enlarged. */
export type Pan = {
  translateX: number;
  translateY: number;
};

const INITIAL_PAN = {
  translateX: 0,
  translateY: 0,
};

/**
 * Moves a picture that is shown `zoom` times its size with the mouse, as far
 * as the pointer goes. At its own size it stays where it is, and goes back
 * there from elsewhere, once it is not `held` by something else.
 */
export const usePan = (zoom: number, held = false) => {
  const active = zoom !== 1;
  const [pan, setPan] = useState<Pan>(INITIAL_PAN);
  const [cursor, setCursor] = useState<'grab' | 'grabbing' | 'initial'>(
    active ? 'grab' : 'initial'
  );
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  /** Ends the drag under way. */
  const dropRef = useRef<() => void>(undefined);

  useEffect(() => {
    setCursor(active ? 'grab' : 'initial');
  }, [active]);

  useEffect(() => {
    if (!active && !held) setPan(INITIAL_PAN);
  }, [active, held]);

  useEffect(() => () => dropRef.current?.(), []);

  const handleMouseDown: MouseEventHandler<HTMLElement> = (evt) => {
    // The other buttons open a menu, whose release nobody hears of.
    if (!active || evt.button !== 0) return;
    evt.preventDefault();
    dropRef.current?.();
    const drag = new AbortController();
    dropRef.current = () => drag.abort();
    setCursor('grabbing');

    let { clientX, clientY } = evt;
    const move = (moved: MouseEvent) => {
      moved.preventDefault();
      moved.stopPropagation();
      const byX = (moved.clientX - clientX) / zoomRef.current;
      const byY = (moved.clientY - clientY) / zoomRef.current;
      ({ clientX, clientY } = moved);
      setPan((p) => ({ translateX: p.translateX + byX, translateY: p.translateY + byY }));
    };
    const release = (released: MouseEvent) => {
      released.preventDefault();
      setCursor('grab');
      drag.abort();
    };
    document.addEventListener('mousemove', move, { signal: drag.signal });
    document.addEventListener('mouseup', release, { signal: drag.signal });
  };

  return {
    pan,
    setPan: setPan as Dispatch<SetStateAction<Pan>>,
    cursor,
    onMouseDown: handleMouseDown,
  };
};
