import React, { Fragment, RefObject } from 'react';
import { config, toRem } from 'folds';
import { TimelineEventErrorBoundary } from '../../../components/error-boundary';
import type { EventItem } from '../../../../backend/protocol.gen';
import type { SettingValue, useTimeZone } from '../../../state/preferences';
import type { TimelineRow } from '../timelineRows';
import { gapIdOf } from './gapId';
import type { TimelineRowContext } from './rowContext';
import { DayDivider, NewMessagesDivider, TimelineGap } from './TimelineDividers';
import { TimelineRowView } from './TimelineRowView';

type TimelineRowsProps = {
  /** The mounted rows, in order. */
  rows: ReadonlyArray<TimelineRow>;
  showHidden: boolean;
  messageLayout: SettingValue<'messageLayout'>;
  messageSpacing: SettingValue<'messageSpacing'>;
  timeZone: ReturnType<typeof useTimeZone>;
  dateFormatString: string;
  /** The gaps being loaded, and those that could not be. */
  gapLoading: ReadonlySet<string>;
  gapFailed: ReadonlySet<string>;
  gapObserverRef: RefObject<IntersectionObserver | undefined>;
  retryGap: (gapId: string) => void;
  /** The `id` of the event to mark. */
  highlightId?: string;
  /** The `id` of the message being edited. */
  editId?: string;
  isHiddenContentVisible: (eventId: string | undefined) => boolean;
  ctx: TimelineRowContext;
};

/** What a row that fails to draw says of its event. */
const typeOf = ({ body }: EventItem): string => ('eventType' in body ? body.eventType : body.t);

/** The mounted rows, each with what stands above and below it. */
export function TimelineRows({
  rows,
  showHidden,
  messageLayout,
  messageSpacing,
  timeZone,
  dateFormatString,
  gapLoading,
  gapFailed,
  gapObserverRef,
  retryGap,
  highlightId,
  editId,
  isHiddenContentVisible,
  ctx,
}: TimelineRowsProps) {
  const gapAt = (eventId: string | undefined, after: boolean) => {
    if (!eventId) return null;
    const gapId = gapIdOf(eventId, after);
    return (
      <TimelineGap
        gapId={gapId}
        failed={gapFailed.has(gapId)}
        loading={gapLoading.has(gapId)}
        space={messageSpacing}
        observer={gapObserverRef}
        onLoad={retryGap}
      />
    );
  };
  const inset = messageLayout === 'compact' ? config.space.S400 : toRem(64);

  return rows.map(
    ({ item, poll, images, collapse, dayDivider, newDivider, gapBefore, gapAfter }) => {
      const marked = highlightId !== undefined && images?.some(({ id }) => id === highlightId);
      return (
        // A row stays mounted while others come and go around it.
        <Fragment key={`${showHidden}:${item.id}`}>
          {gapBefore && gapAt(item.eventId, false)}
          {newDivider && <NewMessagesDivider messageSpacing={messageSpacing} />}
          {dayDivider && (
            <DayDivider
              ts={item.ts}
              messageSpacing={messageSpacing}
              timeZone={timeZone}
              dateFormatString={dateFormatString}
            />
          )}
          <TimelineEventErrorBoundary eventType={typeOf(item)} inset={inset}>
            <TimelineRowView
              item={item}
              poll={poll}
              images={images}
              highlightId={marked ? highlightId : undefined}
              collapse={collapse}
              highlight={item.id === highlightId}
              edit={item.id === editId}
              hiddenContentVisible={isHiddenContentVisible(item.eventId)}
              ctx={ctx}
            />
          </TimelineEventErrorBoundary>
          {gapAfter && gapAt(item.eventId, true)}
        </Fragment>
      );
    }
  );
}
