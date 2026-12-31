import React, { ReactNode, RefObject } from 'react';
import { Box, Scroll, config, toRem } from 'folds';
import { type SettingValue } from '../../../state/preferences';
import * as css from '../RoomTimeline.css';
import { TimelinePlace } from '../timelinePlace';
import { RoomDetails, RoomSummary } from '../../../../backend/protocol.gen';
import { RoomIntro } from '../../../components/room-intro';

type TimelineFrameProps = {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  place: TimelinePlace;
  onScroll: () => void;
  /** Its messages are still to come. */
  loading: boolean;
  /** The view was put where it opens. */
  placed: boolean;
  live: boolean;
  /** What scrolls, in order. */
  children: ReactNode;
  /** What stands over it. */
  over: ReactNode;
};

/** What a timeline scrolls in, and the room that is made above and below its rows. */
export function TimelineFrame({
  scrollRef,
  contentRef,
  place,
  onScroll,
  loading,
  placed,
  live,
  children,
  over,
}: TimelineFrameProps) {
  return (
    <Box grow="Yes" style={{ position: 'relative', minHeight: 0 }}>
      <Scroll
        ref={scrollRef}
        className={css.TimelineScroll}
        visibility="Hover"
        onScroll={onScroll}
        style={{
          overflowAnchor: 'none',
          ...(place.fromBottom && { display: 'flex', flexDirection: 'column-reverse' }),
        }}
        data-testid="timeline"
        data-timeline-loading={loading || undefined}
        data-timeline-placed={placed || undefined}
        data-timeline-live={live || undefined}
      >
        <Box
          ref={contentRef}
          direction="Column"
          justifyContent="End"
          shrink="No"
          style={{ minHeight: '100%', padding: `${config.space.S600} 0` }}
        >
          <div ref={place.aboveRef} data-room-above />
          {children}
          <div ref={place.belowRef} data-room-below />
        </Box>
      </Scroll>
      {over}
    </Box>
  );
}

type TimelineIntroProps = {
  room: RoomSummary;
  details: RoomDetails;
  direct: boolean;
  messageLayout: SettingValue<'messageLayout'>;
};
/** Above the first message of a room. */
export function TimelineIntro({ room, details, direct, messageLayout }: TimelineIntroProps) {
  return (
    <div
      data-room-intro
      style={{
        padding: `${config.space.S700} ${config.space.S400} ${config.space.S600} ${
          messageLayout === 'compact' ? config.space.S400 : toRem(64)
        }`,
      }}
    >
      <RoomIntro room={room} details={details} direct={direct} />
    </div>
  );
}
