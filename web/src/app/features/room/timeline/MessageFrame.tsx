import React, { ReactNode, RefObject } from 'react';
import classNames from 'classnames';
import { Scroll } from 'folds';
import type { TimelinePlace } from '../timelinePlace';
import * as css from './messageFrame.css';

type MessageFrameProps = {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  place: TimelinePlace;
  onScroll: () => void;
  /** Its messages are not all here that it opens with. */
  isLoading: boolean;
  /** The view was put where it opens. */
  isPlaced: boolean;
  /** It ends with the newest message. */
  isLive: boolean;
  /** Stands over the messages, and does not scroll with them. */
  over: ReactNode;
  children: ReactNode;
};

/**
 * Where the messages are scrolled. `place` makes room above and below them,
 * in elements whose height is its alone. The scrolled element and its content
 * stay the same as long as the timeline is there.
 */
export function MessageFrame({
  scrollRef,
  contentRef,
  place,
  onScroll,
  isLoading,
  isPlaced,
  isLive,
  over,
  children,
}: MessageFrameProps) {
  return (
    <div className={css.Place}>
      <Scroll
        ref={scrollRef}
        className={classNames(css.Scrolled, place.fromBottom && css.FromBottom)}
        visibility="Hover"
        onScroll={onScroll}
        data-testid="timeline"
        data-timeline-loading={isLoading || undefined}
        data-timeline-placed={isPlaced || undefined}
        data-timeline-live={isLive || undefined}
      >
        <div ref={contentRef} className={css.Content}>
          <div ref={place.aboveRef} data-room-above />
          {children}
          <div ref={place.belowRef} data-room-below />
        </div>
      </Scroll>
      {over}
    </div>
  );
}
