import { RefObject, useEffect } from 'react';
import { observeTimelineTouches } from '../utils/timelineTouch';

/** Share scroll/hold ownership with every touch activation inside the timeline. */
export const useSuppressClickAfterScroll = (ref: RefObject<HTMLElement | null>): void => {
  useEffect(() => {
    const el = ref.current;
    return el ? observeTimelineTouches(el) : undefined;
  }, [ref]);
};
