import { RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { scrollWithRows } from '../../../utils/dom';

const ROW = '[data-testid="search-result"][data-event-id]';

type Anchor = { view: string; eventId: string; top: number; scrollTop: number };

/**
 * The first row at least partly in sight, where it is in the scroller, and
 * the scroller's offset then.
 */
const rowInSight = (scroller: HTMLElement, view: string): Anchor | undefined => {
  const { top } = scroller.getBoundingClientRect();
  const rows = scroller.querySelectorAll<HTMLElement>(ROW);
  for (let i = 0; i < rows.length; i += 1) {
    const rect = rows[i].getBoundingClientRect();
    const eventId = rows[i].getAttribute('data-event-id');
    if (eventId && rect.bottom > top) {
      return { view, eventId, top: rect.top - top, scrollTop: scroller.scrollTop };
    }
  }
  return undefined;
};

/**
 * Keeps a list's rows from moving under the reader. The row first in sight
 * stays where it is when rows come or go above it, or a group above it
 * grows or shrinks. At the very top of the list, nobody is reading under
 * newer rows: they simply show at the top, unless someone is at the list (a
 * mouse or pen over it, a row with keyboard focus, a finger on it). Then the
 * rows under them hold, and the newer rows show at the top as soon as
 * nobody is at the list any more, unless the reader scrolled meanwhile.
 *
 * The row is taken again after every render and every scroll; a render that
 * follows a scroll (the user's, or the virtualizer's own correction) only
 * takes it again, so scrolling is never undone. A change of `view` (another
 * account or filter) starts over.
 */
export function useHeldRows(scrollRef: RefObject<HTMLElement | null>, view: string): void {
  const anchor = useRef<Anchor>(undefined);
  const at = useRef({ hover: false, focus: false, touch: false });
  // Newer rows were held above the top of the list for someone at it.
  const heldAtTop = useRef(false);
  // The offset this hook last scrolled to, to tell its own scrolls apart.
  const ownScroll = useRef<number | undefined>(undefined);
  const someoneAt = () => at.current.hover || at.current.focus || at.current.touch;

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return undefined;
    heldAtTop.current = false;
    const release = () => {
      if (!heldAtTop.current || someoneAt()) return;
      heldAtTop.current = false;
      ownScroll.current = 0;
      scroller.scrollTop = 0;
      anchor.current = rowInSight(scroller, view);
    };
    const onScroll = () => {
      const own =
        ownScroll.current !== undefined && Math.abs(scroller.scrollTop - ownScroll.current) < 1;
      if (!own) heldAtTop.current = false;
      ownScroll.current = undefined;
      anchor.current = rowInSight(scroller, view);
    };
    const onPointerEnter = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') at.current.hover = true;
    };
    const onPointerLeave = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      at.current.hover = false;
      release();
    };
    const onFocusIn = (event: FocusEvent) => {
      at.current.focus = event.target instanceof Element && event.target.matches(':focus-visible');
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && scroller.contains(event.relatedTarget)) return;
      at.current.focus = false;
      release();
    };
    const onTouchStart = () => {
      at.current.touch = true;
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length > 0) return;
      at.current.touch = false;
      release();
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('pointerenter', onPointerEnter);
    scroller.addEventListener('pointerleave', onPointerLeave);
    scroller.addEventListener('focusin', onFocusIn);
    scroller.addEventListener('focusout', onFocusOut);
    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
    scroller.addEventListener('touchend', onTouchEnd, { passive: true });
    scroller.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('pointerenter', onPointerEnter);
      scroller.removeEventListener('pointerleave', onPointerLeave);
      scroller.removeEventListener('focusin', onFocusIn);
      scroller.removeEventListener('focusout', onFocusOut);
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [scrollRef, view]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const held = anchor.current;
    if (held && held.view === view && held.scrollTop === scroller.scrollTop) {
      const atTop = held.scrollTop < 1;
      const node =
        !atTop || someoneAt()
          ? scroller.querySelector<HTMLElement>(
              `${ROW}[data-event-id="${CSS.escape(held.eventId)}"]`
            )
          : null;
      if (node) {
        const moved =
          node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - held.top;
        if (Math.abs(moved) >= 1) {
          scrollWithRows(scroller, moved);
          ownScroll.current = scroller.scrollTop;
          if (atTop) heldAtTop.current = true;
        }
      }
    }
    anchor.current = rowInSight(scroller, view);
  });
}
