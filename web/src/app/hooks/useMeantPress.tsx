import React, {
  MouseEvent,
  ReactNode,
  RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { isSecondPress, madeAt, pressRefused, typedSince } from '../utils/presses';

/** Nobody answers to what has just come into sight faster than this. */
const REACTS_MS = 250;
/** Drawn by then, also where the browser tells no frame. */
const DRAWN_MS = 1000;
/** A page that is told of a press this soon has not stood still. */
const PROMPT_MS = 50;

/** Marks a button that acts for good, or what is around it, for `useMeantPress`. */
export const ACT = { 'data-act': '' };

/** Nothing hears of the press. A button that sends its form does so by itself. */
const refuse = (evt: MouseEvent) => {
  evt.stopPropagation();
  evt.preventDefault();
  pressRefused(madeAt(evt.nativeEvent), evt.detail === 0);
};

/**
 * For the frame around buttons that act for good at once (`ACT`): a press made
 * before or just after they changed in sight (`offered` names what there is)
 * was meant for what stood there before, and does nothing. A list that only
 * grew at its end took nobody's place. Neither does the second press of a
 * double click: it would do the same again, take it back, or hit what came in
 * its place. With `opens` the frame came by a press itself, and only the second
 * one of that is not meant: a dialog can be tried again. What changes in it later is as anywhere.
 */
export const useMeantPress = (what: string | readonly string[], opens = false) => {
  const isList = typeof what !== 'string';
  const offered = isList ? what.join('\n') : what;
  const last = useRef<string | undefined>(opens ? undefined : offered);
  /** Since when a press can be meant for what there is; not yet, until it is drawn. */
  const meantFrom = useRef(opens ? Infinity : -Infinity);
  /** When what a press opened came, drawn or not. */
  const came = useRef(Infinity);
  /** What there is came with the press that opened the frame, and has not changed since. */
  const opening = useRef(false);
  /** A busy browser tells of a press before the timer that notes what is drawn. */
  const framed = useRef(false);
  useLayoutEffect(() => {
    if (last.current === offered) return undefined;
    const before = last.current;
    last.current = offered;
    opening.current = before === undefined;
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
      const known =
        at >= meantFrom.current || (opening.current && (drawn || typedSince(came.current)));
      const until = opens ? meantFrom.current : undefined;
      if (known && !isSecondPress(at, evt.detail === 0, until, meantFrom.current)) {
        // The one that opened it is over.
        if (opens) meantFrom.current = -Infinity;
        return;
      }
      refuse(evt);
    },
    [opens]
  );
};

/** So many pixels further, a button can be where a finger was on its way to another. */
const MOVED_PX = 4;
/** Also one that got smaller stands where it stood. */
const isWithin = (one: DOMRect, place: DOMRect): boolean =>
  one.left >= place.left - MOVED_PX &&
  one.top >= place.top - MOVED_PX &&
  one.right <= place.right + MOVED_PX &&
  one.bottom <= place.bottom + MOVED_PX;
/** By how much of it is in sight, for what a list or a window cuts off. */
const PARTS = Array.from({ length: 21 }, (_, i) => i / 20);

/**
 * How often what acts in the `frame` came to its place in the window: as it came, and whenever it
 * moved since, whatever moved it. Zero before that. With it a look at once, which says whether it
 * has moved since the last one.
 *
 * Nothing runs while it stands still: the browser tells once it is no longer whole within its place,
 * once more or less of it is in sight, and once the window has another size, by which that place is
 * counted. All that is a frame late, and what it changes is drawn later still: whoever is told of a
 * press looks, too, and hears of a move until then.
 */
const useArrivals = (frame: RefObject<HTMLElement | null>, watched: boolean) => {
  const [arrivals, setArrivals] = useState(0);
  /** As counted, which `arrivals` follows once it is drawn. */
  const counted = useRef(0);
  const stood = useRef<{ places: DOMRect[]; width: number; height: number } | undefined>(undefined);
  const observers = useRef<IntersectionObserver[]>([]);
  const look = useCallback((): boolean => {
    const acts = Array.from(frame.current?.querySelectorAll('[data-act]') ?? []);
    const now = acts.map((act) => act.getBoundingClientRect());
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    const before = stood.current;
    // By where it last arrived: a slow move is one, too.
    const moved =
      before?.places.length !== now.length ||
      !now.every((one, i) => isWithin(one, before.places[i]));
    if (!moved && before.width === width && before.height === height) return false;
    const places = moved ? now : before.places;
    stood.current = { places, width, height };
    observers.current.forEach((one) => one.disconnect());
    observers.current = acts.flatMap((act, i) => {
      const { left, top, right, bottom } = places[i];
      const rootMargin = [top, width - right, height - bottom, left]
        .map((gap) => `${MOVED_PX - gap}px`)
        .join(' ');
      return [{ rootMargin, threshold: 1 }, { threshold: PARTS }].map((options) => {
        const observer = new IntersectionObserver(() => look(), options);
        observer.observe(act);
        return observer;
      });
    });
    if (moved) {
      counted.current += 1;
      setArrivals(counted.current);
    }
    return moved;
  }, [frame]);
  const drawn = useRef(0);
  useLayoutEffect(() => {
    drawn.current = arrivals;
  }, [arrivals]);
  const hasMoved = useCallback(() => look() || counted.current !== drawn.current, [look]);
  // Before it is drawn.
  useLayoutEffect(() => {
    if (!watched) return undefined;
    look();
    window.addEventListener('resize', look);
    return () => {
      window.removeEventListener('resize', look);
      observers.current.forEach((one) => one.disconnect());
      stood.current = undefined;
    };
  }, [look, watched]);
  return [watched ? arrivals : 0, hasMoved] as const;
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
  const watched = comes && offered.length > 0;
  const [arrivals, hasMoved] = useArrivals(frame, watched);
  const onlyMeant = useMeantPress(comes ? `${offered} ${arrivals}` : offered, opens);
  const handlePress = (evt: MouseEvent) => {
    // One that waited for what moved it is told of before the browser tells of the move.
    if (
      watched &&
      hasMoved() &&
      evt.target instanceof Element &&
      evt.target.closest('[data-act]')
    ) {
      refuse(evt);
      return;
    }
    onlyMeant(evt);
  };
  return (
    <div
      ref={frame}
      style={{ display: 'contents' }}
      onClickCapture={handlePress}
      {...(opens ? ACT : undefined)}
    >
      {children}
    </div>
  );
}
