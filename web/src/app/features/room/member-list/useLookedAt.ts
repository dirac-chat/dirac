import { RefObject, useEffect, useRef, useState } from 'react';

/** So long after the pointer left, or the list was scrolled, somebody may still look at it, in ms. */
const LOOKS_ON_MS = 1000;

export type LookedAt = {
  /** The pointer is over the list, or it was scrolled a moment ago. */
  held: boolean;
  /** How far down in the window the pointer is while it is over the list; a finger is none. */
  pointerY: RefObject<number | undefined>;
};

/** Whether somebody looks at a list, so that nothing in it is to move by itself. */
export const useLookedAt = (scrollRef: RefObject<HTMLElement | null>): LookedAt => {
  const [held, setHeld] = useState(false);
  const pointerY = useRef<number>(undefined);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const letGoSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (pointerY.current === undefined) setHeld(false);
      }, LOOKS_ON_MS);
    };
    const onPointer = (evt: PointerEvent) => {
      if (evt.pointerType === 'touch') return;
      pointerY.current = evt.clientY;
      setHeld(true);
    };
    const onLeave = () => {
      if (pointerY.current === undefined) return;
      pointerY.current = undefined;
      letGoSoon();
    };
    const onScroll = () => {
      setHeld(true);
      letGoSoon();
    };
    scroller.addEventListener('pointerover', onPointer);
    scroller.addEventListener('pointermove', onPointer);
    scroller.addEventListener('pointerleave', onLeave);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      scroller.removeEventListener('pointerover', onPointer);
      scroller.removeEventListener('pointermove', onPointer);
      scroller.removeEventListener('pointerleave', onLeave);
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);

  return { held, pointerY };
};
