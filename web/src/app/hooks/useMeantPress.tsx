import React, {
  MouseEvent,
  ReactNode,
  RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { isSecondPress, madeAt, typedSince } from '../utils/presses';

/** Nobody answers to what has just come into sight faster than this. */
const REACTS_MS = 250;
/** Drawn by then, also where the browser tells no frame. */
const DRAWN_MS = 1000;
/** A page that is told of a press this soon has not stood still. */
const PROMPT_MS = 50;

/** Marks a button that acts for good, or what is around it, for `useMeantPress`. */
export const ACT = { 'data-act': '' };

/**
 * For the frame around buttons that act for good at once (`ACT`): a press made
 * before or just after they changed in sight (`offered` names what there is)
 * was meant for what stood there before, and does nothing. A list that only
 * grew at its end took nobody's place. Neither does the second press of a
 * double click: it would do the same again, take it back, or hit what came in
 * its place. With `opens` the frame came by a press itself, and only the second
 * one of that is not meant: a dialog can be tried again.
 */
export const useMeantPress = (what: string | readonly string[], opens = false) => {
  const isList = typeof what !== 'string';
  const offered = isList ? what.join('\n') : what;
  const last = useRef<string | undefined>(opens ? undefined : offered);
  /** Since when a press can be meant for what there is; not yet, until it is drawn. */
  const meantFrom = useRef(opens ? Infinity : -Infinity);
  /** When what a press opened came, drawn or not. */
  const came = useRef(Infinity);
  /** A busy browser tells of a press before the timer that notes what is drawn. */
  const framed = useRef(false);
  useLayoutEffect(() => {
    if (last.current === offered) return undefined;
    const before = last.current;
    last.current = offered;
    if (isList && (before === '' || offered.startsWith(`${before}\n`))) return undefined;
    // A dialog that was asked for is waited for.
    const reacts = before === undefined ? 0 : REACTS_MS;
    if (before === undefined) came.current = performance.now();
    meantFrom.current = Infinity;
    framed.current = false;
    let timer = 0;
    const seen = () => {
      window.clearTimeout(timer);
      if (meantFrom.current === Infinity) meantFrom.current = performance.now() + reacts;
    };
    timer = window.setTimeout(seen, DRAWN_MS);
    // A frame is told of before it is drawn.
    const frame = window.requestAnimationFrame(() => {
      framed.current = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(seen);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      // Strict mode undoes this once for trial.
      if (meantFrom.current === Infinity) meantFrom.current = performance.now() + reacts;
    };
  }, [offered, isList]);
  return useCallback(
    (evt: MouseEvent) => {
      const act = evt.target instanceof Element && evt.target.closest('[data-act]');
      // React tells of a press in a dialog that something in here opened, too.
      if (!act || !evt.currentTarget.contains(act)) return;
      const at = madeAt(evt.nativeEvent);
      const drawn = framed.current && performance.now() - at < PROMPT_MS;
      // Whoever has typed in a dialog knows of it, however late it is drawn.
      const known = at >= meantFrom.current || (opens && (drawn || typedSince(came.current)));
      if (known && !isSecondPress(at, evt.detail === 0, opens ? meantFrom.current : undefined)) {
        // The one that opened it is over.
        if (opens) meantFrom.current = -Infinity;
        return;
      }
      evt.stopPropagation();
      // A button that sends its form does so by itself.
      evt.preventDefault();
    },
    [opens]
  );
};

/** So many pixels further, a button can be where a finger was on its way to another. */
const MOVED_PX = 4;

/**
 * How often what acts in the `frame` came to its place on the screen: as it came, and whenever it
 * moved since, whatever moved it. Zero before that.
 */
const useArrivals = (frame: RefObject<HTMLElement | null>, watched: boolean): number => {
  const [arrivals, setArrivals] = useState(0);
  // Before it is drawn.
  useLayoutEffect(() => {
    if (!watched) return undefined;
    let before: number[] | undefined;
    let next = 0;
    // Nothing tells of a move by itself.
    const look = () => {
      const acts = frame.current?.querySelectorAll('[data-act]') ?? [];
      const now = Array.from(acts, (act) => act.getBoundingClientRect()).flatMap((at) => [
        at.left,
        at.top,
      ]);
      const last = before;
      // By where it last arrived: a slow move is one, too.
      if (last?.length !== now.length || now.some((at, i) => Math.abs(at - last[i]) > MOVED_PX)) {
        before = now;
        setArrivals((times) => times + 1);
      }
      next = window.requestAnimationFrame(look);
    };
    look();
    return () => window.cancelAnimationFrame(next);
  }, [frame, watched]);
  return watched ? arrivals : 0;
};

/**
 * `useMeantPress` around the parts of a list or, with `opens`, the button of a dialog. What `comes`
 * by itself into what stands there is new also where the frame comes with it, and whenever it moves:
 * something else was in its place.
 */
export function MeantPresses({
  offered = '',
  opens = false,
  comes = false,
  children,
}: {
  offered?: string | readonly string[];
  opens?: boolean;
  comes?: boolean;
  children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const arrivals = useArrivals(frame, comes && offered.length > 0);
  const onlyMeant = useMeantPress(comes ? `${offered} ${arrivals}` : offered, opens);
  return (
    <div
      ref={frame}
      style={{ display: 'contents' }}
      onClickCapture={onlyMeant}
      {...(opens ? ACT : undefined)}
    >
      {children}
    </div>
  );
}
