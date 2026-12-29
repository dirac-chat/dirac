import { useCallback, useEffect, useRef, useState } from 'react';
import type { TimelineItem } from '../../../backend/protocol.gen';

/** How long the messages of an answer may come after it. */
const WAIT_MS = 1000;

/** The ID of the oldest event (`step` 1) or the newest (-1), whatever stands before or after it. */
export const outermostEvent = (items: ReadonlyArray<TimelineItem>, step: 1 | -1) => {
  let index = step === 1 ? 0 : items.length - 1;
  while (index >= 0 && index < items.length && items[index].kind !== 'event') index += step;
  return items[index]?.id;
};

/**
 * Whether a timeline has all there is on one side of it: the older (`step` 1)
 * or the newer (-1), as told by the answer to a request for more (`answered`).
 *
 * The answer can come before its messages. What stands for them stays until
 * they are here (`joined`): without either the timeline would be shorter for a
 * moment, and the view move. They are here once another event is the outermost
 * one than when they were asked for, which none that comes in at the other
 * side changes. An answer that brings none is waited out.
 */
export const useEdgeReached = <P>(
  params: P,
  items: ReadonlyArray<TimelineItem>,
  step: 1 | -1,
  wait = WAIT_MS
) => {
  const [answer, setAnswer] = useState<{ params: P; edge?: string; waited: boolean }>();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const current = answer?.params === params ? answer : undefined;
  // What asks for more can do so before the answer is rendered.
  const answeredRef = useRef<P>(undefined);

  useEffect(() => {
    if (!current || current.waited) return undefined;
    const timer = window.setTimeout(() => setAnswer({ ...current, waited: true }), wait);
    return () => window.clearTimeout(timer);
  }, [current, wait]);

  /** Before a request: what to call when its answer says that there is no more. */
  const ask = useCallback(() => {
    const edge = outermostEvent(itemsRef.current, step);
    return () => {
      answeredRef.current = params;
      setAnswer({ params, edge, waited: false });
    };
  }, [params, step]);
  /** Whether there is nothing to ask for any more, known at once. */
  const isAnswered = useCallback(() => answeredRef.current === params, [params]);

  return {
    answered: !!current,
    joined: !!current && (current.waited || current.edge !== outermostEvent(items, step)),
    ask,
    isAnswered,
  };
};
