import { PointerEvent, RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { Move } from './arrange';
import { DropGroup, Span, edgeScroll, groupDrop, roomDrop } from './drop';
import type { Movable } from './useArranging';

/** The milliseconds of the frame `edgeScroll` is given for, and the most one counts for. */
const FRAME = 1000 / 60;
const LONGEST_FRAME = 100;

const spanOf = (element: Element, id: string): Span => {
  const { top, bottom } = element.getBoundingClientRect();
  return { id, top, bottom };
};
const all = (within: Element, what: string) =>
  Array.from(within.querySelectorAll<HTMLElement>(what));

/**
 * Dragging a row or a group by its grip, with a mouse, a finger or a pen. The
 * places are read off the page: `data-group` is a group's section, with
 * `data-takes` while rooms may be dropped there, and `data-row` a room in it.
 */
export const useDragging = ({
  scroll,
  mayLeave,
  onHold,
  onDrop,
}: {
  scroll: RefObject<HTMLElement | null>;
  mayLeave: (what: Movable) => boolean;
  onHold: (what: Movable | undefined) => void;
  onDrop: (move: Move) => void;
}) => {
  const [held, setHeld] = useState<Movable>();
  const line = useRef<HTMLDivElement>(null);
  const latest = useRef({ mayLeave, onHold, onDrop });
  latest.current = { mayLeave, onHold, onDrop };
  const stop = useRef<() => void>(undefined);
  useEffect(() => () => stop.current?.(), []);

  const grab = useCallback(
    (evt: PointerEvent<HTMLElement>, what: Movable) => {
      const area = scroll.current;
      const grip = evt.currentTarget;
      const lifted = grip.closest<HTMLElement>(what.group ? '[data-heading]' : '[data-row]');
      if (evt.button !== 0 || !evt.isPrimary || !area || !lifted || stop.current) return;
      evt.preventDefault();
      const { pointerId } = evt;
      const startY = evt.clientY;
      const startScroll = area.scrollTop;
      let y = startY;
      let x = evt.clientX;
      let target: Move | undefined;
      let frame = 0;
      let drawnAt: number | undefined;
      // Less than a pixel is kept for the next frame: not every browser scrolls by it.
      let rest = 0;

      const find = (): (Move & { line: number }) | undefined => {
        const sections = all(area, '[data-group]');
        if (what.group) {
          const spans = sections.slice(1).map((one) => spanOf(one, one.dataset.group ?? ''));
          const drop = groupDrop(spans, y, what.roomId);
          return drop && { ...what, to: what.from, ...drop };
        }
        const free = latest.current.mayLeave(what);
        const groups = sections
          .filter(
            (one) => one.dataset.takes !== undefined && (free || one.dataset.group === what.from)
          )
          .map((one): DropGroup => {
            const { id, ...edges } = spanOf(one, one.dataset.group ?? '');
            const rooms = all(one, '[data-row]').filter((row) => row !== lifted);
            // The one that is held is drawn elsewhere, but its place counts.
            const own = lifted.closest('[data-group]') === one ? [spanOf(lifted, what.roomId)] : [];
            const moved = y - startY + area.scrollTop - startScroll;
            const stands = own.map((span) => ({
              ...span,
              top: span.top - moved,
              bottom: span.bottom - moved,
            }));
            return {
              spaceId: id,
              ...edges,
              rooms: [...rooms.map((row) => spanOf(row, row.dataset.row ?? '')), ...stands].sort(
                (a, b) => a.top - b.top
              ),
            };
          });
        const drop = roomDrop(groups, y, what.roomId);
        return drop && { ...what, to: drop.spaceId, before: drop.before, line: drop.line };
      };

      const draw = (now: number) => {
        // Its row was taken off the page, as when someone else removed it from
        // the space: no event of the pointer reaches the grip any more.
        if (!grip.isConnected) {
          stop.current?.();
          return;
        }
        const { top, bottom, left, right } = area.getBoundingClientRect();
        // As far in a second on every screen, however many frames it draws; one
        // that was held up does not leap.
        const frames = Math.min(now - (drawnAt ?? now), LONGEST_FRAME) / FRAME;
        drawnAt = now;
        rest += edgeScroll(y, top, bottom) * frames;
        const whole = Math.trunc(rest);
        rest -= whole;
        area.scrollTop += whole;
        lifted.style.transform = `translateY(${y - startY + area.scrollTop - startScroll}px)`;
        // Beside the page there is no place: let go there, it goes back.
        const beside = x < left || x > right || y < top || y > bottom;
        const found = beside ? undefined : find();
        target = found && {
          roomId: found.roomId,
          from: found.from,
          to: found.to,
          group: found.group,
          before: found.before,
        };
        const mark = line.current;
        if (mark?.parentElement) {
          mark.style.display = found ? '' : 'none';
          const origin = mark.parentElement.getBoundingClientRect().top;
          if (found) mark.style.top = `${found.line - origin - 1}px`;
        }
        frame = requestAnimationFrame(draw);
      };
      const listening = new AbortController();
      const end = (drop: boolean) => {
        listening.abort();
        cancelAnimationFrame(frame);
        lifted.style.transform = '';
        stop.current = undefined;
        setHeld(undefined);
        latest.current.onHold(undefined);
        if (drop && target) latest.current.onDrop(target);
      };
      const { signal } = listening;
      const mine = (then: (of: globalThis.PointerEvent) => void) => (of: globalThis.PointerEvent) =>
        of.pointerId === pointerId && then(of);
      const follow = mine((moved) => {
        x = moved.clientX;
        y = moved.clientY;
      });
      const drop = mine((up) => {
        x = up.clientX;
        y = up.clientY;
        cancelAnimationFrame(frame);
        draw(performance.now());
        end(true);
      });
      const cancel = mine(() => end(false));
      const onKey = (key: KeyboardEvent) => {
        if (key.key !== 'Escape') return;
        key.preventDefault();
        key.stopPropagation();
        end(false);
      };
      grip.setPointerCapture(pointerId);
      grip.addEventListener('pointermove', follow, { signal });
      grip.addEventListener('pointerup', drop, { signal });
      grip.addEventListener('pointercancel', cancel, { signal });
      grip.addEventListener('lostpointercapture', cancel, { signal });
      window.addEventListener('keydown', onKey, { signal, capture: true });
      stop.current = () => end(false);
      setHeld(what);
      latest.current.onHold(what);
      frame = requestAnimationFrame(draw);
    },
    [scroll]
  );

  return { held, line, grab };
};
