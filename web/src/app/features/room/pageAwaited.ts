import { useCallback, useEffect, useRef } from 'react';
import type { TimelineItem } from '../../../backend/protocol.gen';
import { outermostEvent } from './useEdgeReached';

/** How long the messages of a page may come after the answer that they do. */
export const PAGE_WAIT_MS = 1000;
/**
 * The same once a page before has brought nothing yet: nearly all are here by
 * then. They show with the next frame, or 100 ms later where none comes
 * (`backend/replica.ts`), and what a scroller had asked for ahead of them is not
 * to be taken for a page that brings none.
 */
export const PAGE_SOON_MS = 250;

/** A page of messages that was answered. */
export type AnsweredPage<P> = {
  /** The timeline it was for. */
  params: P;
  /** The outermost event as it was asked for: another one is here with the page. */
  edge?: string;
  /** When it was asked for (`performance.now()`). */
  askedAt: number;
  /** Whether the page before it had brought nothing by then. */
  afterNothing: boolean;
  /** How much of the wait has passed: `PAGE_SOON_MS`, or all of it. */
  passed?: 'soon' | 'all';
};

/**
 * Whether the messages of an answered page are waited for, for a timeline whose
 * outermost event is `edge`. Somebody who has scrolled since it was asked for
 * (`scrolledAt`) can be at the end sooner than they are here: one page more is
 * asked for ahead of them then, and no third.
 */
export const pageAwaited = <P>(
  page: AnsweredPage<P> | undefined,
  params: P,
  edge: string | undefined,
  scrolledAt: number
): boolean => {
  if (!page || page.params !== params || page.edge !== edge) return false;
  if (page.passed === 'all') return false;
  if (page.afterNothing) return page.passed !== 'soon';
  return scrolledAt <= page.askedAt;
};

/**
 * Holds back the next page on one side of a timeline, the older (`step` 1) or
 * the newer (-1), until the messages of the last one are here. An answer does
 * not wait for the frame that its messages show with: whoever looks before that
 * whether there are enough counts those from before, and asks for one page more
 * each time. A page can bring none, so the wait ends by itself, and `lookAgain`
 * is called.
 */
export const usePageAwaited = <P>(
  params: P,
  items: ReadonlyArray<TimelineItem>,
  step: 1 | -1,
  lookAgain: () => void
) => {
  const edge = outermostEvent(items, step);
  const edgeRef = useRef(edge);
  edgeRef.current = edge;
  const pageRef = useRef<AnsweredPage<P>>(undefined);
  const timersRef = useRef<number[]>([]);
  const stop = useCallback(
    () => timersRef.current.forEach((timer) => window.clearTimeout(timer)),
    []
  );
  useEffect(() => stop, [stop]);

  /** Before a request: what to call when it was answered. */
  const ask = useCallback(() => {
    const from = edgeRef.current;
    const last = pageRef.current;
    const afterNothing = last?.params === params && last.edge === from;
    const askedAt = performance.now();
    return () => {
      stop();
      const page: AnsweredPage<P> = { params, edge: from, askedAt, afterNothing };
      pageRef.current = page;
      if (edgeRef.current !== from) return;
      const passes = (passed: 'soon' | 'all') => () => {
        page.passed = passed;
        if (pageRef.current === page && edgeRef.current === from) lookAgain();
      };
      timersRef.current = [
        window.setTimeout(passes('soon'), PAGE_SOON_MS),
        window.setTimeout(passes('all'), PAGE_WAIT_MS),
      ];
    };
  }, [params, stop, lookAgain]);

  /** Whether they are waited for, last scrolled by the user at `scrolledAt`. */
  const isAwaited = useCallback(
    (scrolledAt: number) => pageAwaited(pageRef.current, params, edgeRef.current, scrolledAt),
    [params]
  );

  return { ask, isAwaited, edge };
};
