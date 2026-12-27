import { RefObject, useEffect, useRef, useState } from 'react';

/** So long after the pointer left, or the list was scrolled, somebody may still look at it, in ms. */
const LOOKS_ON_MS = 1000;

export type LookedAt = {
  /** A pointer is over the list or a finger on it, or was a moment ago, or it was scrolled then. */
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
    const fingers = new Set<number>();
    const letGoSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (pointerY.current === undefined && fingers.size === 0) setHeld(false);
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
    const onTouch = ({ target, changedTouches }: TouchEvent) => {
      const own = new Set(Array.from(changedTouches, ({ identifier }) => identifier));
      own.forEach((finger) => fingers.add(finger));
      setHeld(true);
      // What it came down on hears of its end, also when that has left the list.
      const onLift = (evt: Event) => {
        Array.from((evt as TouchEvent).changedTouches).forEach(({ identifier }) => {
          if (own.delete(identifier)) fingers.delete(identifier);
        });
        if (own.size > 0) return;
        target?.removeEventListener('touchend', onLift);
        target?.removeEventListener('touchcancel', onLift);
        letGoSoon();
      };
      target?.addEventListener('touchend', onLift);
      target?.addEventListener('touchcancel', onLift);
    };
    const onScroll = () => {
      setHeld(true);
      letGoSoon();
    };
    scroller.addEventListener('pointerover', onPointer);
    scroller.addEventListener('pointermove', onPointer);
    scroller.addEventListener('pointerleave', onLeave);
    scroller.addEventListener('touchstart', onTouch, { passive: true });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      scroller.removeEventListener('pointerover', onPointer);
      scroller.removeEventListener('pointermove', onPointer);
      scroller.removeEventListener('pointerleave', onLeave);
      scroller.removeEventListener('touchstart', onTouch);
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);

  return { held, pointerY };
};
